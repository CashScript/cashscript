// Observations: patterns worth a second look when reviewing one contract on its own. They are review prompts, not
// findings: in a multi-contract system a sibling contract often checks what one contract leaves open. Where an
// observation cannot be decided from the source, it says so instead of staying silent.
import { FunctionAnalysis, isUnconditional, Row } from './analysis.js';
import {
  capabilityOf,
  categoryPart,
  FieldConstraint,
  fieldRef,
  hasFunctionArgument,
  hasValue,
  isConstantLike,
  isNoToken,
  isWhole,
  readsOutput,
  valuesOf,
  width,
  Width,
} from './classify.js';
import type { Observation } from './types.js';
import { ACTIVE_INPUT_INDEX, concreteInt, key, negate, OUTPUT_FIELDS, some, SymValue } from './values.js';

export function observationsOf(
  analysis: FunctionAnalysis,
  render: (v: SymValue) => string,
  argumentTypesEnforced: boolean,
): Observation[] {
  return [
    ...outputSharedByInputs(analysis, render),
    ...recreatedOutputFieldsUnconstrained(analysis, render),
    ...categoryExclusionOnly(analysis, render, argumentTypesEnforced),
    ...categoryOnlyInput(analysis, render, argumentTypesEnforced),
  ];
}

// ------------------------------------------------------------------ output-shared-by-inputs

// An output is constrained from input values, but nothing stops two inputs of this contract from checking the same
// output: the active input index is not pinned, the input count is not pinned to 1, and the output index is not
// the active input index plus a constant
function outputSharedByInputs(analysis: FunctionAnalysis, render: (v: SymValue) => string): Observation[] {
  const inputs = analysis.counts.inputs;
  if (analysis.pin !== null || (inputs.max !== null && inputs.max <= 1n)) return [];
  const out: Observation[] = [];
  for (const row of analysis.rows.out.values()) {
    if (row.activeOffset !== null || row.quantified) continue;
    const derived = row.constraints.filter((c) => valuesOf(c).some(readsInputs) || (c.when && readsInputs(c.when)));
    if (!derived.length || derived.every((c) => c.guards.some(fixesActiveIndex))) continue;
    if (analysis.activeSet && derived.every((c) => c.guards.some(mentionsActiveIndex))) continue;
    out.push(sharedOutput(row, derived, render));
  }
  return out;
}

const SHARED_CONSEQUENCE = 'and the input count is not pinned to 1: two inputs of this contract may check the same output';

function sharedOutput(row: Row, derived: FieldConstraint[], render: (v: SymValue) => string): Observation {
  const fields = [...new Set(derived.map((c) => c.subject.field))];
  const where = row.fixed !== null ? `output ${row.fixed}` : `the output at index ${render(row.idx)}`;
  const index =
    row.fixed !== null
      ? 'at a fixed index'
      : some(row.idx, (x) => x.t === 'activeIndex')
        ? 'at an index computed from the active input index but not equal to it plus a constant'
        : 'at an index the analysis cannot tie to the active input (it may be chosen by the spender)';
  return {
    id: 'output-shared-by-inputs',
    message: `${where} is constrained from input values (${fields.join(', ')}) ${index}, ${SHARED_CONSEQUENCE}`,
    positions: [`out[${rowLabel(row, render)}]`],
    details: { fields },
  };
}

// ------------------------------------------------------------------ recreated-output-fields-unconstrained

// An output with the locking bytecode of an input (a recreated contract) with a field that no check establishes.
// A field counts as established when a check fixes it (equality to a constant, to the same field of an input, or
// to an expression of the transaction), bounds it (`value >= in.value`: the spender may only add), or sets it from
// a function argument that another unconditional check fixes. Anything else is listed: no check at all, or a check
// that leaves it open (a free function argument, another output, a part of the field, a condition, a relation).
function recreatedOutputFieldsUnconstrained(analysis: FunctionAnalysis, render: (v: SymValue) => string): Observation[] {
  const out: Observation[] = [];
  for (const row of analysis.rows.out.values()) {
    const recreation = row.constraints.find(
      (c) => c.subject.field === 'lockingBytecode' && c.op === '==' && isWhole(c.subject.projection) && isRecreation(c),
    );
    if (!recreation || !hasValue(recreation)) continue;
    const { unconstrained, partly } = fieldCoverage(row, recreation, pinnedArguments(analysis));
    if (!unconstrained.length && !partly.length) continue;
    const label = rowLabel(row, render);
    const parts = [
      unconstrained.length ? `${unconstrained.join(', ')} without any check` : '',
      partly.length ? `${partly.join(', ')} only partly established (${PARTLY_KINDS})` : '',
    ].filter(Boolean);
    out.push({
      id: 'recreated-output-fields-unconstrained',
      message: `output ${label} has the locking bytecode ${render(recreation.rhs)} but leaves ${parts.join('; ')}`,
      positions: [`out[${label}]`],
      details: { unconstrained, partlyConstrained: partly },
    });
  }
  return out;
}

const PARTLY_KINDS = 'a free function argument, another output, part of the field, a condition or a relation';

// Function arguments fixed by an unconditional equality with a value that involves no function argument
function pinnedArguments(analysis: FunctionAnalysis): Set<string> {
  const pinned = new Set<string>();
  for (const c of analysis.constraints) {
    if ((c.category !== 'other' && c.category !== 'relation') || !isUnconditional(c)) continue;
    const e = c.expression;
    if (e.t !== 'bin' || e.op !== '==') continue;
    for (const [side, other] of [
      [e.l, e.r],
      [e.r, e.l],
    ]) {
      if (side.t === 'param' && side.kind === 'argument' && !hasFunctionArgument(other)) pinned.add(side.name);
    }
  }
  return pinned;
}

// A check establishes a field when it fixes it (equality to a constant, the same field of an input, or an expression
// of the transaction with no free function argument and no other output) or bounds it by an inequality
function establishes(c: FieldConstraint, pinned: Set<string>): boolean {
  if (!isWhole(c.subject.projection) || c.when) return false;
  if (c.strength === 'oneOf') return valuesOf(c).every(isConstantLike);
  if (c.strength === 'constant' || c.strength === 'copiedFromInput' || c.strength === 'inequality') return true;
  if (!hasValue(c) || readsOutput(c.rhs)) return false;
  return !some(c.rhs, (x) => x.t === 'param' && x.kind === 'argument' && !pinned.has(x.name));
}

// The fields of a recreated output that no check establishes on the paths where the recreation is checked; a field
// with some other check is "partly" established
function fieldCoverage(
  row: Row,
  recreation: FieldConstraint,
  pinned: Set<string>,
): { unconstrained: string[]; partly: string[] } {
  const recreationGuards = new Set(recreation.guards.map(key));
  const fixed = new Set<string>();
  const partly = new Set<string>(row.relationFields);
  for (const c of row.constraints) {
    const applies = c.guards.every((g) => recreationGuards.has(key(g)));
    if (applies && establishes(c, pinned)) fixed.add(c.subject.field);
    else partly.add(c.subject.field);
    if (applies && c.subject.field === 'tokenCategory' && hasValue(c) && c.op === '==' && isNoToken(c.rhs)) {
      fixed.add('tokenAmount');
      fixed.add('nftCommitment');
    }
  }
  for (const field of OUTPUT_FIELDS)
    if (!fixed.has(field) && fixedOnBothBranches(row, field, recreationGuards, pinned)) fixed.add(field);
  return {
    unconstrained: OUTPUT_FIELDS.filter((f) => !fixed.has(f) && !partly.has(f)),
    partly: OUTPUT_FIELDS.filter((f) => !fixed.has(f) && partly.has(f)),
  };
}

// fixed under g on one branch and under !g on the other
function fixedOnBothBranches(row: Row, field: string, baseGuards: Set<string>, pinned: Set<string>): boolean {
  const extra = row.constraints
    .filter((c) => c.subject.field === field && establishes(c, pinned))
    .map((c) => c.guards.filter((g) => !baseGuards.has(key(g))))
    .filter((gs) => gs.length === 1)
    .map((gs) => gs[0]);
  return extra.some((g) => extra.some((h) => key(h) === key(negate(g))));
}

// ------------------------------------------------------------------ category-exclusion-only

// An output whose token category is only constrained by exclusions that leave some capability of the excluded
// category allowed (or where that cannot be told); grouped by what is excluded and how. An exclusion through the
// 32-byte category id excludes every capability and raises nothing.
function categoryExclusionOnly(
  analysis: FunctionAnalysis,
  render: (v: SymValue) => string,
  enforced: boolean,
): Observation[] {
  const groups = new Map<string, { positions: string[]; value: string; comparison: string }>();
  for (const row of analysis.rows.out.values()) {
    const category = row.constraints.filter((c) => c.subject.field === 'tokenCategory');
    const exclusions = category.filter(
      (c): c is FieldConstraint & { rhs: SymValue } => hasValue(c) && c.op === '!=' && !isNoToken(c.rhs),
    );
    if (!exclusions.length || category.some((c) => c.op === '==' || c.op === 'in')) continue;
    for (const c of exclusions) {
      if (categoryPart(c.subject) === 'categoryId') continue;
      const comparison = exclusionForm(c, c.rhs, enforced);
      const value = render(c.rhs);
      const groupKey = `${comparison}|${key(c.rhs)}`;
      const group = groups.get(groupKey) ?? { positions: [], value, comparison };
      group.positions.push(`out[${rowLabel(row, render)}]`);
      groups.set(groupKey, group);
    }
  }
  return [...groups.values()].map((g) => ({
    id: 'category-exclusion-only',
    message: `${g.positions.join(', ')}: token category constrained only by exclusion of ${g.value} (${g.comparison})`,
    positions: g.positions,
    details: { excluded: g.value, comparison: g.comparison },
  }));
}

const FULL_CATEGORY = 'the full tokenCategory is compared with';

function exclusionForm(c: FieldConstraint, rhs: SymValue, enforced: boolean): string {
  if (!isWhole(c.subject.projection))
    return 'a part of the tokenCategory is compared, so which tokens are excluded is not stated';
  const w = width(rhs, enforced);
  const capability = capabilityOf(rhs);
  if (w?.bytes === 32) {
    return `${FULL_CATEGORY} a value ${widthText(w, 32)}, so mutable and minting tokens of that category are not excluded`;
  }
  if (w?.bytes === 33 || capability)
    return `${FULL_CATEGORY} category + capability, so only the ${capability ?? 'given'} capability is excluded`;
  return `${FULL_CATEGORY} a value whose width the analysis cannot tell, so which capabilities are excluded is not known`;
}

// "of 32 bytes", or "declared as bytes32 (not checked by the VM)"
function widthText(w: Width, bytes: number): string {
  return w.checked ? `of ${bytes} bytes` : `declared as bytes${bytes} (a width the VM does not check)`;
}

// ------------------------------------------------------------------ category-only-input

// An input identified only by its token category: with a bare 32-byte category, fungible tokens or any immutable NFT
// of the category match. A commitment equality, a locking bytecode or an outpoint check identifies it further.
function categoryOnlyInput(analysis: FunctionAnalysis, render: (v: SymValue) => string, enforced: boolean): Observation[] {
  const out: Observation[] = [];
  for (const row of analysis.rows.in.values()) {
    const identifying = row.constraints.some(
      (c) =>
        (c.op === '==' || c.op === 'in') &&
        ['nftCommitment', 'lockingBytecode', 'outpointTransactionHash'].includes(c.subject.field),
    );
    if (identifying) continue;
    const noFungible = row.constraints.some(
      (c) => c.subject.field === 'tokenAmount' && hasValue(c) && c.op === '==' && concreteInt(c.rhs) === 0n,
    );
    for (const c of row.constraints) {
      if (c.subject.field !== 'tokenCategory' || c.op !== '==' || c.when || !hasValue(c)) continue;
      const observation = categoryOnly(row, c, c.rhs, noFungible, render, enforced);
      if (observation) out.push(observation);
    }
  }
  return out;
}

function categoryOnly(
  row: Row,
  c: FieldConstraint,
  rhs: SymValue,
  noFungible: boolean,
  render: (v: SymValue) => string,
  enforced: boolean,
): Observation | undefined {
  const w = width(rhs, enforced);
  const categoryId = categoryPart(c.subject) === 'categoryId';
  if (!isWhole(c.subject.projection) && !categoryId) return undefined;
  if (!categoryId && w && w.bytes !== 32) return undefined;
  const label = rowLabel(row, render);
  const matches = categoryId
    ? 'a token of that category with any capability matches'
    : noFungible
      ? 'any immutable NFT of that category matches'
      : 'fungible tokens or any immutable NFT of that category match';
  const what = categoryId
    ? 'compared through its 32-byte category id'
    : w
      ? `a bare category ${widthText(w, 32)}`
      : 'a value whose width the analysis cannot tell (if it is a bare 32-byte category, the following applies)';
  return {
    id: 'category-only-input',
    message: `input ${label} is identified only by its token category ${render(rhs)}, ${what}: ${matches}`,
    positions: [`in[${label}]`],
    details: { category: render(rhs), comparison: categoryId ? 'categoryId' : w ? 'fullCategory' : 'unknownWidth' },
  };
}

// ------------------------------------------------------------------ helpers

// The index as the positions show it: a number, the active input index plus an offset, or the expression
function rowLabel(row: Row, render: (v: SymValue) => string): string {
  if (row.fixed !== null) return String(row.fixed);
  const offset = row.activeOffset;
  if (offset !== null) return `${ACTIVE_INPUT_INDEX}${offset > 0 ? `+${offset}` : offset < 0 ? offset : ''}`;
  return render(row.idx);
}

const readsInputs = (v: SymValue): boolean =>
  some(v, (x) => (x.t === 'intro' && x.io === 'in') || (x.t === 'nullary' && x.op === 'this.activeBytecode'));

function isRecreation(c: FieldConstraint): boolean {
  if (!hasValue(c)) return false;
  const source = fieldRef(c.rhs);
  if (source?.io === 'in' && source.field === 'lockingBytecode' && isWhole(source.projection)) return true;
  return some(c.rhs, (x) => x.t === 'nullary' && x.op === 'this.activeBytecode');
}

const mentionsActiveIndex = (g: SymValue): boolean => some(g, (x) => x.t === 'activeIndex');

// a guard that can only hold for one value of this.activeInputIndex: `A == k`, `x && A == k`, `A == k ? x : false`
function fixesActiveIndex(g: SymValue): boolean {
  if (g.t === 'bin' && g.op === '==') {
    return (
      (g.l.t === 'activeIndex' && concreteInt(g.r) !== undefined) ||
      (g.r.t === 'activeIndex' && concreteInt(g.l) !== undefined)
    );
  }
  if (g.t === 'bin' && g.op === '&&') return fixesActiveIndex(g.l) || fixesActiveIndex(g.r);
  if (g.t === 'ite' && g.b.t === 'bool' && !g.b.v) return fixesActiveIndex(g.c);
  return false;
}
