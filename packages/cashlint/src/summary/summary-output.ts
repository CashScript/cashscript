// From the internal analysis to the public ContractSummary. All expressions are rendered here, with one alias table
// per function so that names in `definitions` match the rendered constraints. Every constraint carries every
// condition it was established under: branch conditions, the premise of `!A || B`, and the loops it sits in.
import { createHash } from 'crypto';
import { createRequire } from 'module';
import { version as cashcVersion } from 'cashc';
import {
  AccountedCheck as InternalAccountedCheck,
  analyseFunction,
  FunctionAnalysis,
  isUnconditional,
  Row,
} from './analysis.js';
import { Constraint, FieldConstraint, hasValue, Projection, valuesOf } from './classify.js';
import type { SourceUnit } from './interpreter.js';
import { observationsOf } from './observations.js';
import {
  AccountedCheck,
  ActiveInputIndex,
  Check,
  CompilerOptionsUsed,
  ContractSummary,
  CountSummary,
  FieldEntry,
  FieldSummary,
  FunctionSummary,
  FurtherOutputs,
  PositionIndex,
  PositionSummary,
  Provenance,
  SignatureCheck,
  SourceReference,
  SUMMARY_SCHEMA_VERSION,
} from './types.js';
import {
  ACTIVE_INPUT_INDEX,
  AliasTable,
  concreteInt,
  key,
  linearIndex,
  LoopContext,
  OUTPUT_FIELDS,
  render,
  RenderContext,
  some,
  SymValue,
} from './values.js';

const toolVersion = (createRequire(import.meta.url)('../../package.json') as { version: string }).version;

export class FunctionNotFoundError extends Error {}

export function summarizeUnit(
  unit: SourceUnit,
  compilerOptions: CompilerOptionsUsed,
  functionName?: string,
): ContractSummary {
  const contract = unit.ast.contract!;
  const definitions = contract.functions.filter((f) => !functionName || f.name === functionName);
  if (functionName && !definitions.length)
    throw new FunctionNotFoundError(`Function '${functionName}' not found in contract ${contract.name}`);
  return {
    schemaVersion: SUMMARY_SCHEMA_VERSION,
    provenance: provenanceOf(unit, compilerOptions),
    contract: contract.name,
    file: unit.fileName,
    constructorParameters: contract.parameters.map((p) => ({ name: p.name, type: String(p.type) })),
    functions: definitions.map((definition) =>
      toFunctionSummary(analyseFunction(unit, contract, definition), compilerOptions),
    ),
  };
}

function provenanceOf(unit: SourceUnit, compilerOptions: CompilerOptionsUsed): Provenance {
  const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
  const imported = Object.entries(unit.sources).map(([file, text]) => ({ file, sha256: sha256(text) }));
  return {
    tool: 'cashlint',
    toolVersion,
    cashcVersion,
    compilerOptions,
    sources: [{ file: unit.fileName, sha256: sha256(unit.code) }, ...imported],
  };
}

function toFunctionSummary(analysis: FunctionAnalysis, compilerOptions: CompilerOptionsUsed): FunctionSummary {
  const rc: RenderContext = { pin: analysis.pin, aliases: new AliasTable(reservedNames(analysis)) };
  const r = (v: SymValue): string => render(v, rc);
  const c = analysis.constraints;
  const { accounting } = analysis;
  const summary: FunctionSummary = {
    name: analysis.definition.name,
    parameters: analysis.definition.parameters.map((p) => ({ name: p.name, type: String(p.type) })),
    line: analysis.definition.location.start.line,
    activeInputIndex: activeInputIndex(analysis),
    inputCount: countSummary(analysis, 'inputs', r),
    outputCount: countSummary(analysis, 'outputs', r),
    inputs: positions(analysis, 'in', rc),
    outputs: positions(analysis, 'out', rc),
    furtherOutputs: furtherOutputs(analysis),
    signatures: c.flatMap((x) => (x.category === 'signature' ? [signatureCheck(x, c, r)] : [])),
    timeChecks: c.flatMap((x) => (x.category === 'timeCheck' ? [check(timeCheckText(x, r), x, r)] : [])),
    relations: c.flatMap((x) => (x.category === 'relation' ? [check(r(x.expression), x, r)] : [])),
    otherChecks: c.flatMap((x) => otherCheck(x, analysis, r)),
    notAnalysed: accounting.notAnalysed.map(accountedCheck),
    unreachable: accounting.unreachable.map(accountedCheck),
    observations: observationsOf(analysis, r, compilerOptions.enforceFunctionParameterTypes),
    loops: analysis.loops.map(({ line, handling, iterations, condition }) => ({ line, handling, iterations, condition })),
    controlPaths: analysis.controlPaths.toString(),
    accounting: {
      checks: accounting.checks,
      analysed: accounting.analysed,
      notAnalysed: accounting.notAnalysed.length,
      unreachable: accounting.unreachable.length,
      complete: accounting.complete,
    },
    definitions: {},
  };
  summary.definitions = definitionsOf(rc);
  return summary;
}

// Names an alias may not take: parameters, constants and loop variables keep theirs
function reservedNames(analysis: FunctionAnalysis): Set<string> {
  return new Set([
    ...analysis.contract.parameters.map((p) => p.name),
    ...analysis.definition.parameters.map((p) => p.name),
    ...analysis.unit.ast.constants.map((constant) => constant.name),
    ...analysis.loops.flatMap((l) => l.carried ?? []),
  ]);
}

function activeInputIndex(analysis: FunctionAnalysis): ActiveInputIndex {
  if (analysis.pin !== null) return { kind: 'fixed', index: analysis.pin };
  if (analysis.activeSet) return { kind: 'oneOf', indices: analysis.activeSet };
  return { kind: 'free' };
}

function countSummary(analysis: FunctionAnalysis, which: 'inputs' | 'outputs', r: (v: SymValue) => string): CountSummary {
  const count = analysis.counts[which];
  const toNumber = (n: bigint | null): number | null => (n === null ? null : Number(n));
  return {
    exact: toNumber(count.exact),
    min: toNumber(count.min),
    max: toNumber(count.max),
    otherBounds: count.other.map((c) => check(`tx.${which}.length ${c.op} ${r(c.rhs)}`, c, r)),
  };
}

// ------------------------------------------------------------------ conditions

// The conditions a constraint holds under. A check inside a loop holds when the loop runs at least once, unless it
// is about the loop's own index (then it holds for every index the loop visits, a statement that is also true when
// the loop does not run).
function conditionsOf(c: Constraint, r: (v: SymValue) => string, row?: Row): string[] | undefined {
  const fromLoops = c.loops
    .filter((loop) => loop !== row?.quantified?.loop)
    .map((loop) => `the loop at line ${loop.line} runs at least once`);
  const when = c.category === 'field' && c.when ? [r(c.when)] : [];
  const conditions = [...c.guards.map(r), ...when, ...fromLoops];
  return conditions.length ? conditions : undefined;
}

const loopsOf = (c: Constraint): number[] | undefined => (c.loops.length ? c.loops.map((loop) => loop.line) : undefined);

// ------------------------------------------------------------------ positions

function positions(analysis: FunctionAnalysis, io: 'in' | 'out', rc: RenderContext): PositionSummary[] {
  const rows = [...analysis.rows[io].values()].filter(
    (row) => row.constraints.length || row.relationFields.size || row.read.size || row.notAnalysedFields.size,
  );
  if (io === 'out') rows.push(...unlistedOutputsWithinBound(analysis, rows));
  return rows.sort(byIndex).map((row) => position(analysis, row, rc));
}

// Outputs within a constant output-count bound that no check mentions: listed explicitly, every field unconstrained
function unlistedOutputsWithinBound(analysis: FunctionAnalysis, rows: Row[]): Row[] {
  const max = analysis.counts.outputs.max;
  if (max === null) return [];
  const listed = new Set(rows.filter((row) => row.fixed !== null && !row.quantified).map((row) => row.fixed));
  const coveredFrom = loopCoverage(rows);
  const extra: Row[] = [];
  for (let i = 0; i < Number(max); i++) {
    if (listed.has(i) || (coveredFrom !== undefined && i >= coveredFrom)) continue;
    extra.push(emptyRow(i));
  }
  return extra;
}

const emptyRow = (i: number): Row => ({
  io: 'out',
  idx: { t: 'int', v: BigInt(i) },
  fixed: i,
  activeOffset: null,
  quantified: null,
  constraints: [],
  relationFields: new Set(),
  read: new Set(),
  notAnalysedFields: new Set(),
});

// The first output index from which a counted loop checks every output: a loop up to tx.outputs.length, over the
// index `counter + k` with k >= 0, whose checks have no condition other than the loop. When the loop starts at one
// of several constants (a cursor advanced in branches), only the outputs from the largest start on are certain.
function loopCoverage(rows: Row[]): number | undefined {
  const starts = rows.flatMap((row) => {
    const q = row.quantified;
    if (!q || q.offset < 0 || !row.constraints.length) return [];
    const from = q.loop.from ? possibleInts(q.loop.from) : undefined;
    const toEnd = q.loop.to?.t === 'nullary' && q.loop.to.op === 'tx.outputs.length';
    const unconditional = row.constraints.every(
      (c) => !c.guards.length && !c.when && c.loops.every((loop) => loop === q.loop),
    );
    return from?.length && toEnd && unconditional ? [Math.max(...from) + q.offset] : [];
  });
  return starts.length ? Math.min(...starts) : undefined;
}

// The values an integer may take when it is a constant or a choice between constants, else undefined
function possibleInts(v: SymValue): number[] | undefined {
  const c = concreteInt(v);
  if (c !== undefined) return [Number(c)];
  if (v.t === 'ite') {
    const [a, b] = [possibleInts(v.a), possibleInts(v.b)];
    return a && b ? [...a, ...b] : undefined;
  }
  if (v.t !== 'bin' || (v.op !== '+' && v.op !== '-')) return undefined;
  const [l, r] = [possibleInts(v.l), possibleInts(v.r)];
  if (!l || !r || l.length * r.length > 64) return undefined;
  return l.flatMap((x) => r.map((y) => (v.op === '+' ? x + y : x - y)));
}

function byIndex(a: Row, b: Row): number {
  const rank = (row: Row): number => (row.fixed !== null && !row.quantified ? row.fixed : 1e9);
  return rank(a) - rank(b);
}

function position(analysis: FunctionAnalysis, row: Row, rc: RenderContext): PositionSummary {
  const fieldNames = [
    ...new Set([
      ...(row.io === 'out' ? OUTPUT_FIELDS : []),
      ...row.constraints.map((c) => c.subject.field),
      ...row.relationFields,
      ...row.notAnalysedFields,
    ]),
  ];
  const mentioned = new Set([
    ...row.constraints.map((c) => c.subject.field),
    ...row.relationFields,
    ...row.notAnalysedFields,
  ]);
  return {
    index: positionIndex(row, rc),
    label: rowLabel(row, rc),
    fields: fieldNames.map((field) => fieldSummary(analysis, row, field, rc)),
    read: [...row.read].filter((f) => !mentioned.has(f)),
  };
}

function rowLabel(row: Row, rc: RenderContext): string {
  if (row.fixed !== null) return String(row.fixed);
  const offset = row.activeOffset;
  if (offset !== null) return `${ACTIVE_INPUT_INDEX}${offset > 0 ? `+${offset}` : offset < 0 ? offset : ''}`;
  const text = render(row.idx, rc);
  // an index built from nested conditions gets a name, explained under `definitions`
  return text.length > 40 || some(row.idx, (x) => x.t === 'ite') ? rc.aliases!.name(row.idx, 'index') : text;
}

function positionIndex(row: Row, rc: RenderContext): PositionIndex {
  const q = row.quantified;
  if (q) {
    const r = (v: SymValue | undefined): string => (v ? render(v, rc) : '?');
    return {
      kind: 'loop',
      variable: q.loop.counter ?? '?',
      offset: q.offset,
      from: r(q.loop.from),
      to: r(q.loop.to),
      line: q.loop.line,
    };
  }
  if (row.fixed !== null) return { kind: 'fixed', index: row.fixed };
  if (row.activeOffset !== null) return { kind: 'activeRelative', offset: row.activeOffset };
  return { kind: 'expression', expression: rowLabel(row, rc) };
}

// Soundness: a field is `constrained` only through a recognised check (with all its conditions); `notAnalysed` when
// a check the analysis did not follow reads it; `unconstrained` only when neither applies
function fieldSummary(analysis: FunctionAnalysis, row: Row, field: string, rc: RenderContext): FieldSummary {
  const r = (v: SymValue): string => render(v, rc);
  const constrained: FieldEntry[] = row.constraints
    .filter((c) => c.subject.field === field)
    .map((c) => constrainedEntry(c, analysis, row, r));
  if (row.relationFields.has(field) && !constrained.length) constrained.push(...relationEntries(analysis, row, field, r));
  const unanalysed = notAnalysedReason(analysis, row, field);
  const entries: FieldEntry[] = [
    ...constrained,
    ...(unanalysed ? [{ status: 'notAnalysed' as const, reason: unanalysed }] : []),
  ];
  return { field, entries: entries.length ? entries : [{ status: 'unconstrained' }] };
}

function constrainedEntry(c: FieldConstraint, analysis: FunctionAnalysis, row: Row, r: (v: SymValue) => string): FieldEntry {
  const copiedFrom =
    c.strength === 'copiedFromInput' && hasValue(c) && c.rhs.t === 'intro' ? indexText(c.rhs.idx, analysis.pin) : undefined;
  const common = {
    status: 'constrained' as const,
    projection: projectionText(c.subject.projection, c.subject.asInt),
    strength: c.strength,
    copiedFrom,
    condition: conditionsOf(c, r, row),
    loops: loopsOf(c),
    source: sourceOf(c),
  };
  return hasValue(c)
    ? { ...common, operator: c.op, value: r(c.rhs) }
    : { ...common, operator: 'in', values: valuesOf(c).map(r) };
}

function relationEntries(analysis: FunctionAnalysis, row: Row, field: string, r: (v: SymValue) => string): FieldEntry[] {
  const relations = analysis.constraints.filter(
    (c): c is Extract<Constraint, { category: 'relation' }> =>
      c.category === 'relation' && c.fields.some((f) => f.field === field && key(f.idx) === key(row.idx)),
  );
  return relations.map((c) => ({
    status: 'constrained',
    operator: 'relation',
    value: r(c.expression),
    strength: 'relation',
    condition: conditionsOf(c, r),
    loops: loopsOf(c),
    source: sourceOf(c),
  }));
}

function notAnalysedReason(analysis: FunctionAnalysis, row: Row, field: string): string | undefined {
  if (row.notAnalysedFields.has(field)) return 'read by a check that was not analysed';
  if (row.io === 'out' && analysis.notAnalysedFieldsAtUnknownIndex.has(field)) {
    return 'a check that was not analysed reads this field at an index it could not determine';
  }
  return undefined;
}

function indexText(idx: SymValue, pin: number | null): string {
  const lin = linearIndex(idx, pin);
  if (lin.kind === 'constant') return String(lin.offset);
  return render(idx, { pin });
}

function projectionText(p: Projection, asInt: boolean): string | undefined {
  const range = (from: number, to: number | null): string => `[${from}:${to ?? ''}]`;
  const text = ((): string | undefined => {
    switch (p.kind) {
      case 'whole':
        return undefined;
      case 'categoryId':
        return '[0:32] (category id)';
      case 'capability':
        return '[32:] (capability)';
      case 'range':
        return range(p.from, p.to);
      case 'length':
        return p.of ? `${range(p.of.from, p.of.to)}.length` : '.length';
      default:
        return '[symbolic slice]';
    }
  })();
  return asInt ? `int(${text ?? ''})` : text;
}

function furtherOutputs(analysis: FunctionAnalysis): FurtherOutputs {
  if (analysis.counts.outputs.max !== null) return { kind: 'none', reason: 'output count bound' };
  const rows = [...analysis.rows.out.values()];
  const fixed = rows.filter((row) => row.fixed !== null && !row.quantified).map((row) => row.fixed!);
  const fromIndex = fixed.length ? Math.max(...fixed) + 1 : 0;
  const unanalysed = [...analysis.notAnalysedFieldsAtUnknownIndex];
  if (unanalysed.length) return { kind: 'notAnalysed', fromIndex, fields: unanalysed };
  const covered = loopCoverage(rows);
  const loopRow = rows.find((row) => row.quantified);
  if (covered === undefined || !loopRow?.quantified) return { kind: 'unconstrained', fromIndex };
  const line = loopRow.quantified.loop.line;
  return covered <= fromIndex
    ? { kind: 'loop', fromIndex: covered, line }
    : { kind: 'unconstrained', fromIndex, loopFrom: covered, line };
}

// ------------------------------------------------------------------ checks

function signatureCheck(
  c: Extract<Constraint, { category: 'signature' }>,
  all: Constraint[],
  r: (v: SymValue) => string,
): SignatureCheck {
  const comparison = keyComparison(c.key, all);
  const isArgument = c.key.t === 'param' && c.key.kind === 'argument';
  const keyOrigin = isConstantKey(c.key)
    ? 'constant'
    : isArgument
      ? comparison
        ? 'argumentComparedWithConstant'
        : 'argument'
      : 'expression';
  return {
    kind: c.kind,
    key: r(c.key),
    keyOrigin,
    keyComparison: comparison ? r(comparison) : undefined,
    message: c.message ? r(c.message) : undefined,
    condition: conditionsOf(c, r),
    loops: loopsOf(c),
    source: sourceOf(c),
  };
}

const isConstantKey = (v: SymValue): boolean =>
  !some(
    v,
    (x) =>
      ['intro', 'nullary', 'activeIndex', 'opaque', 'loopVariable', 'loopResult'].includes(x.t) ||
      (x.t === 'param' && x.kind === 'argument'),
  );

// `hash160(pk) == owner` or `pk == owner`, unconditional, with owner constant
function keyComparison(pk: SymValue, all: Constraint[]): SymValue | undefined {
  const pkKey = key(pk);
  for (const c of all) {
    if (c.category !== 'other' || !isUnconditional(c) || c.expression.t !== 'bin' || c.expression.op !== '==') continue;
    const sides = [c.expression.l, c.expression.r];
    const hashes = ['hash160', 'sha256', 'hash256'];
    const bindsKey = sides.some(
      (s) => key(s) === pkKey || (s.t === 'call' && hashes.includes(s.fn) && key(s.args[0]) === pkKey),
    );
    if (bindsKey && sides.some(isConstantKey)) return c.expression;
  }
  return undefined;
}

function check(expression: string, c: Constraint, r: (v: SymValue) => string, note?: string): Check {
  return { expression, note, condition: conditionsOf(c, r), loops: loopsOf(c), source: sourceOf(c) };
}

// `tx.time >= x` and `this.age >= x` come from time checks; comparisons with tx.locktime are kept as written
function timeCheckText(c: Extract<Constraint, { category: 'timeCheck' }>, r: (v: SymValue) => string): string {
  return c.timeOp === 'tx.locktime' ? r(c.rhs) : `${c.timeOp} >= ${r(c.rhs)}`;
}

// Checks on arguments and constants, active-index checks other than the pin, and comparisons of a value with itself
function otherCheck(c: Constraint, analysis: FunctionAnalysis, r: (v: SymValue) => string): Check[] {
  if (c.category === 'other') return [check(r(c.expression), c, r, c.note)];
  if (c.category !== 'activeIndex') return [];
  const isPin =
    c.op === '==' && isUnconditional(c) && concreteInt(c.rhs) !== undefined && analysis.pin === Number(concreteInt(c.rhs));
  return isPin ? [] : [check(`${ACTIVE_INPUT_INDEX} ${c.op} ${r(c.rhs)}`, c, r)];
}

function sourceOf(c: Constraint): SourceReference {
  const { location, text, via } = c.fact;
  return { ...location, text, via: via.length ? via : undefined };
}

function accountedCheck(c: InternalAccountedCheck): AccountedCheck {
  return { reason: c.reason, source: { ...c.location, text: c.text, via: c.via.length ? c.via : undefined } };
}

function definitionsOf(rc: RenderContext): Record<string, string> {
  const definitions: Record<string, string> = {};
  const table = rc.aliases!;
  // rendering a definition can register more names, so iterate until the table stops growing
  for (let i = 0; i < table.order.length; i++) {
    const name = table.order[i];
    definitions[name] = render(table.definition(name)!, rc, true);
  }
  return definitions;
}

export type { LoopContext };
