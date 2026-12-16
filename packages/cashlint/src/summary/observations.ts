// Observations: patterns worth a second look when reviewing one contract on its own. They are review prompts, not
// findings: in a multi-contract system a sibling contract often checks what one contract leaves open. Where an
// observation cannot be decided from the source, it says so instead of staying silent.
import { FunctionAnalysis, Row } from './analysis.js';
import {
  capabilityOf,
  FieldConstraint,
  fieldRef,
  hasFunctionArgument,
  hasValue,
  isConstantLike,
  isNoToken,
  readsOutput,
  valuesOf,
  width,
  Width,
} from './classify.js';
import type { Observation } from './types.js';
import { concreteInt, key, negate, OUTPUT_FIELDS, some, SymValue } from './values.js';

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
    positions: [`out[${row.fixed ?? render(row.idx)}]`],
    details: { fields },
  };
}

// ------------------------------------------------------------------ recreated-output-fields-unconstrained

// An output with the locking bytecode of an input (a recreated contract) that leaves some of the five fields without
// a check that fixes them
function recreatedOutputFieldsUnconstrained(analysis: FunctionAnalysis, render: (v: SymValue) => string): Observation[] {
  const out: Observation[] = [];
  for (const row of analysis.rows.out.values()) {
    const recreation = row.constraints.find(
      (c) =>
        c.subject.field === 'lockingBytecode' && c.op === '==' && c.subject.projection.kind === 'whole' && isRecreation(c),
    );
    if (!recreation || !hasValue(recreation)) continue;
    const { unconstrained, partly } = fieldCoverage(row, recreation);
    if (!unconstrained.length && !partly.length) continue;
    const label = row.fixed ?? render(row.idx);
    const parts = [
      unconstrained.length ? `${unconstrained.join(', ')} unconstrained` : '',
      partly.length ? `${partly.join(', ')} only partly constrained (${PARTLY_KINDS})` : '',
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

const PARTLY_KINDS = 'inequality, projection, condition, relation, function argument or another output';

// A check fixes a field when it equals a constant, the same field of an input, or an expression of the transaction
// that involves neither a function argument nor another output
function fixesField(c: FieldConstraint): boolean {
  if (c.subject.projection.kind !== 'whole' || c.when) return false;
  if (c.strength === 'oneOf') return valuesOf(c).every(isConstantLike);
  if (c.strength === 'constant' || c.strength === 'copiedFromInput') return true;
  return c.strength === 'expression' && hasValue(c) && !hasFunctionArgument(c.rhs) && !readsOutput(c.rhs);
}

// The fields of a recreated output that no check fixes on the paths where the recreation is checked; a field with
// some other check is "partly" constrained
function fieldCoverage(row: Row, recreation: FieldConstraint): { unconstrained: string[]; partly: string[] } {
  const recreationGuards = new Set(recreation.guards.map(key));
  const fixed = new Set<string>();
  const partly = new Set<string>(row.relationFields);
  for (const c of row.constraints) {
    const applies = c.guards.every((g) => recreationGuards.has(key(g)));
    if (applies && fixesField(c)) fixed.add(c.subject.field);
    else partly.add(c.subject.field);
    if (applies && c.subject.field === 'tokenCategory' && hasValue(c) && c.op === '==' && isNoToken(c.rhs)) {
      fixed.add('tokenAmount');
      fixed.add('nftCommitment');
    }
  }
  for (const field of OUTPUT_FIELDS)
    if (!fixed.has(field) && fixedOnBothBranches(row, field, recreationGuards)) fixed.add(field);
  return {
    unconstrained: OUTPUT_FIELDS.filter((f) => !fixed.has(f) && !partly.has(f)),
    partly: OUTPUT_FIELDS.filter((f) => !fixed.has(f) && partly.has(f)),
  };
}

// fixed under g on one branch and under !g on the other
function fixedOnBothBranches(row: Row, field: string, baseGuards: Set<string>): boolean {
  const extra = row.constraints
    .filter((c) => c.subject.field === field && fixesField(c))
    .map((c) => c.guards.filter((g) => !baseGuards.has(key(g))))
    .filter((gs) => gs.length === 1)
    .map((gs) => gs[0]);
  return extra.some((g) => extra.some((h) => key(h) === key(negate(g))));
}

// ------------------------------------------------------------------ category-exclusion-only

// An output whose token category is only constrained by exclusions; grouped by what is excluded and how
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
      const comparison = exclusionForm(c, c.rhs, enforced);
      const value = render(c.rhs);
      const groupKey = `${comparison}|${key(c.rhs)}`;
      const group = groups.get(groupKey) ?? { positions: [], value, comparison };
      group.positions.push(`out[${row.fixed ?? render(row.idx)}]`);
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
  if (c.subject.projection.kind === 'categoryId')
    return 'the 32-byte category id is compared, so every capability is excluded';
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
  const categoryId = c.subject.projection.kind === 'categoryId';
  if (c.subject.projection.kind !== 'whole' && !categoryId) return undefined;
  if (!categoryId && w && w.bytes !== 32) return undefined;
  const label = row.fixed ?? render(row.idx);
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

const readsInputs = (v: SymValue): boolean =>
  some(v, (x) => (x.t === 'intro' && x.io === 'in') || (x.t === 'nullary' && x.op === 'this.activeBytecode'));

function isRecreation(c: FieldConstraint): boolean {
  if (!hasValue(c)) return false;
  const source = fieldRef(c.rhs);
  if (source?.io === 'in' && source.field === 'lockingBytecode' && source.projection.kind === 'whole') return true;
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
