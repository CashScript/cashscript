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
import { categoryPart, Constraint, FieldConstraint, hasValue, isWhole, Projection, valuesOf } from './classify.js';
import { AnalysisLimits, DEFAULT_LIMITS, SourceUnit } from './interpreter.js';
import { observationsOf } from './observations.js';
import { toTerm } from './terms.js';
import {
  AccountedCheck,
  ActiveInputIndex,
  Check,
  CompilerOptionsUsed,
  Observation,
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
  SequenceLock,
  SourceReference,
  SUMMARY_SCHEMA_VERSION,
  Term,
  UnmentionedOutputs,
} from './types.js';
import {
  ACTIVE_INPUT_INDEX,
  AliasTable,
  binary,
  concreteBool,
  concreteInt,
  key,
  linearIndex,
  LoopContext,
  OUTPUT_FIELDS,
  render,
  RenderContext,
  some,
  startKeyGeneration,
  SymValue,
  walk,
} from './values.js';

// A value as text and as a term, rendered with the function's alias table
interface Renderer {
  text: (v: SymValue) => string;
  term: (v: SymValue) => Term;
}

const toolVersion = (createRequire(import.meta.url)('../../package.json') as { version: string }).version;

export class FunctionNotFoundError extends Error {}

export function summarizeUnit(
  unit: SourceUnit,
  compilerOptions: CompilerOptionsUsed,
  functionName?: string,
  limits: AnalysisLimits = DEFAULT_LIMITS,
): ContractSummary {
  startKeyGeneration();
  const contract = unit.ast.contract!;
  const definitions = contract.functions.filter((f) => !functionName || f.name === functionName);
  if (functionName && !definitions.length)
    throw new FunctionNotFoundError(`Function '${functionName}' not found in contract ${contract.name}`);
  return {
    schemaVersion: SUMMARY_SCHEMA_VERSION,
    provenance: provenanceOf(unit, compilerOptions, limits),
    contract: contract.name,
    file: unit.fileName,
    constructorParameters: contract.parameters.map((p) => ({ name: p.name, type: String(p.type) })),
    functions: definitions.map((definition) =>
      toFunctionSummary(analyseFunction(unit, contract, definition, limits), compilerOptions),
    ),
  };
}

function provenanceOf(unit: SourceUnit, compilerOptions: CompilerOptionsUsed, limits: AnalysisLimits): Provenance {
  const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
  const imported = Object.entries(unit.sources).map(([file, text]) => ({ file, sha256: sha256(text) }));
  return {
    tool: '@cashscript/analysis',
    toolVersion,
    cashcVersion,
    compilerOptions,
    analysisBudget: limits.budget,
    maxCallDepth: limits.callDepth,
    maxUnroll: limits.unroll,
    sources: [{ file: unit.fileName, sha256: sha256(unit.code) }, ...imported],
  };
}

function toFunctionSummary(analysis: FunctionAnalysis, compilerOptions: CompilerOptionsUsed): FunctionSummary {
  const rc: RenderContext = { pin: analysis.pin, aliases: new AliasTable(reservedNames(analysis)) };
  const r: Renderer = { text: (v) => render(v, rc), term: (v) => toTerm(v, rc) };
  registerContractNames(analysis, rc);
  const c = analysis.constraints;
  const { accounting } = analysis;
  const outputs = positions(analysis, 'out', rc, r);
  const timeChecks = c.flatMap((x) => (x.category === 'timeCheck' ? [timeCheck(x, r)] : []));
  const summary: FunctionSummary = {
    name: analysis.definition.name,
    parameters: analysis.definition.parameters.map((p) => ({ name: p.name, type: String(p.type) })),
    line: analysis.definition.location.start.line,
    activeInputIndex: activeInputIndex(analysis),
    inputCount: countSummary(analysis, 'inputs', r),
    outputCount: countSummary(analysis, 'outputs', r),
    inputs: positions(analysis, 'in', rc, r),
    outputs,
    furtherOutputs: furtherOutputs(analysis, outputs),
    unmentionedOutputs: unmentionedOutputs(analysis, outputs),
    signatures: c.flatMap((x) => (x.category === 'signature' ? [signatureCheck(x, c, r)] : [])),
    timeChecks,
    relations: c.flatMap((x) => (x.category === 'relation' ? [check(x.expression, x, r)] : [])),
    otherChecks: c.flatMap((x) => otherCheck(x, analysis, r)),
    notAnalysed: groupedChecks(accounting.notAnalysed),
    unreachable: groupedChecks(accounting.unreachable),
    observations: [
      ...observationsOf(analysis, r.text, compilerOptions.enforceFunctionParameterTypes),
      ...timeChecks.flatMap(sequenceLockObservation),
    ],
    loops: uniqueLoops(analysis),
    controlPaths: analysis.controlPaths.toString(),
    accounting: {
      checks: accounting.checks,
      analysed: accounting.analysed,
      notAnalysed: accounting.notAnalysed.length,
      unreachable: accounting.unreachable.length,
      complete: accounting.complete,
    },
    definitions: {},
    definitionTerms: {},
    budgetExceeded: analysis.budgetExceeded,
    analysisWork: analysis.work,
  };
  Object.assign(summary, definitionsOf(rc));
  return summary;
}

// A value named both by a local of the function and by a local of a helper it calls is shown with the function's
// name: those names are registered first
function registerContractNames(analysis: FunctionAnalysis, rc: RenderContext): void {
  const seen = new Set<SymValue>();
  for (const c of analysis.constraints) {
    if (c.category === 'notAnalysed') continue;
    for (const v of [...c.guards, ...constraintValuesOf(c)]) {
      walk(v, (x) => void (x.alias && !x.aliasInHelper && rc.aliases!.use(x)), seen);
    }
  }
}

function constraintValuesOf(c: Constraint): SymValue[] {
  switch (c.category) {
    case 'field':
      return [c.subject.idx, ...valuesOf(c), ...(c.when ? [c.when] : [])];
    case 'count':
    case 'activeIndex':
    case 'timeCheck':
      return [c.rhs];
    case 'signature':
      return [c.key, c.signature, ...(c.message ? [c.message] : [])];
    case 'relation':
    case 'other':
      return [c.expression];
    default:
      return [];
  }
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

function countSummary(analysis: FunctionAnalysis, which: 'inputs' | 'outputs', r: Renderer): CountSummary {
  const count = analysis.counts[which];
  const toNumber = (n: bigint | null): number | null => (n === null ? null : Number(n));
  return {
    exact: toNumber(count.exact),
    min: toNumber(count.min),
    max: toNumber(count.max),
    otherBounds: count.other.map((c) => check(binary(c.op, { t: 'nullary', op: `tx.${which}.length` }, c.rhs), c, r)),
  };
}

// ------------------------------------------------------------------ conditions

// The conditions a constraint holds under: branch conditions, the premise of `!A || B`, and for every counted loop
// around it, that the loop runs (`from < to`), except the loop of the row it belongs to (then it holds for every
// index that loop visits, which is also true when the loop does not run). classify.ts makes sure that these
// conditions only mention values outside the loops and the counter of that row's loop.
function conditionValues(c: Constraint, row?: Row): SymValue[] {
  const runs = c.loops
    .filter((loop) => loop !== row?.quantified?.loop)
    .map((loop) => binary('<', loop.from!, loop.to!))
    .filter((condition) => concreteBool(condition) !== true);
  const when = c.category === 'field' && c.when ? [c.when] : [];
  return [...c.guards, ...when, ...runs];
}

function conditionsOf(c: Constraint, r: Renderer, row?: Row): { condition?: string[]; conditionTerms?: Term[] } {
  const values = conditionValues(c, row);
  return values.length ? { condition: values.map(r.text), conditionTerms: values.map(r.term) } : {};
}

const loopsOf = (c: Constraint): number[] | undefined => (c.loops.length ? c.loops.map((loop) => loop.line) : undefined);

// ------------------------------------------------------------------ positions

function positions(analysis: FunctionAnalysis, io: 'in' | 'out', rc: RenderContext, r: Renderer): PositionSummary[] {
  const rows = listedRows(analysis, io).sort(byIndex);
  const labels = new Map(rows.map((row) => [row, rowLabel(row, rc)]));
  return rows.map((row) => position(analysis, row, rows, labels, rc, r));
}

const listedRows = (analysis: FunctionAnalysis, io: 'in' | 'out'): Row[] =>
  [...analysis.rows[io].values()].filter(
    (row) => row.constraints.length || row.relationFields.size || row.read.size || row.notAnalysedFields.size,
  );

// Outputs below a constant output-count bound that no check mentions, as ranges; never one entry per index, so the
// size of the summary does not grow with the bound
function unmentionedOutputs(analysis: FunctionAnalysis, outputs: PositionSummary[]): UnmentionedOutputs[] {
  const max = analysis.counts.outputs.max;
  if (max === null || max <= 0n) return [];
  const rows = listedRows(analysis, 'out');
  const coveredFrom = loopCoverage(rows);
  const end = Math.min(Number(max), coveredFrom ?? Infinity);
  const listed = [...new Set(rows.filter((row) => row.fixed !== null && !row.quantified).map((row) => row.fixed!))]
    .filter((i) => i >= 0 && i < end)
    .sort((a, b) => a - b);
  const ranges: UnmentionedOutputs[] = [];
  const notAnalysedFields = [...analysis.notAnalysedFieldsAtUnknownIndex];
  let next = 0;
  for (const i of [...listed, end]) {
    if (i > next) {
      ranges.push({
        from: next,
        to: i - 1,
        ...capped('mayBeSameAs', positionsReaching(outputs, i - 1)),
        notAnalysedFields: notAnalysedFields.length ? notAnalysedFields : undefined,
      });
    }
    next = i + 1;
  }
  return ranges;
}

// A list of position labels, at most MAX_LABELS of them, and how many more there are: with many positions whose
// indices cannot be told apart, every position would otherwise list every other one
const MAX_LABELS = 10;
function capped<K extends string>(name: K, labels: string[]): Partial<Record<K, string[]> & Record<`${K}More`, number>> {
  if (!labels.length) return {};
  const result: Record<string, unknown> = { [name]: labels.slice(0, MAX_LABELS) };
  if (labels.length > MAX_LABELS) result[`${name}More`] = labels.length - MAX_LABELS;
  return result as Partial<Record<K, string[]> & Record<`${K}More`, number>>;
}

// Labels of the positions whose index is not fixed and may reach an index up to `last` (a loop row starting above
// it cannot)
function positionsReaching(outputs: PositionSummary[], last: number): string[] {
  return outputs
    .filter((p) => p.index.kind !== 'fixed')
    .filter((p) => p.index.kind !== 'loop' || !/^-?\d+$/.test(p.index.from) || Number(p.index.from) + p.index.offset <= last)
    .map((p) => p.label);
}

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

function position(
  analysis: FunctionAnalysis,
  row: Row,
  rows: Row[],
  labels: Map<Row, string>,
  rc: RenderContext,
  r: Renderer,
): PositionSummary {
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
  const sameAs = rows.filter((other) => other !== row && !provablyDistinct(row, other));
  return {
    index: positionIndex(row, labels.get(row)!, r),
    label: labels.get(row)!,
    ...capped(
      'mayBeSameAs',
      sameAs.map((other) => labels.get(other)!),
    ),
    fields: fieldNames.map((field) => fieldSummary(analysis, row, field, sameAs, labels, r)),
    read: [...row.read].filter((f) => !mentioned.has(f)),
  };
}

// Two indices that are certainly different in every transaction: two different constants, the active input index
// with two different offsets, the same base with two different offsets, or a constant below the start of a loop row
function provablyDistinct(a: Row, b: Row): boolean {
  if (a.quantified || b.quantified) {
    const [loopRow, other] = a.quantified ? [a, b] : [b, a];
    const from = loopRow.quantified!.loop.from ? concreteInt(loopRow.quantified!.loop.from) : undefined;
    return (
      !other.quantified &&
      other.fixed !== null &&
      from !== undefined &&
      other.fixed < Number(from) + loopRow.quantified!.offset
    );
  }
  if (a.fixed !== null && b.fixed !== null) return a.fixed !== b.fixed;
  if (a.activeOffset !== null && b.activeOffset !== null) return a.activeOffset !== b.activeOffset;
  const la = linearIndex(a.idx, null);
  const lb = linearIndex(b.idx, null);
  return la.kind === 'symbolic' && lb.kind === 'symbolic' && key(la.base) === key(lb.base) && la.offset !== lb.offset;
}

function rowLabel(row: Row, rc: RenderContext): string {
  if (row.fixed !== null) return String(row.fixed);
  const offset = row.activeOffset;
  if (offset !== null) return `${ACTIVE_INPUT_INDEX}${offset > 0 ? `+${offset}` : offset < 0 ? offset : ''}`;
  const text = render(row.idx, rc);
  // an index built from nested conditions gets a name, explained under `definitions`
  return text.length > 40 || some(row.idx, (x) => x.t === 'ite') ? rc.aliases!.name(row.idx, 'index') : text;
}

function positionIndex(row: Row, label: string, r: Renderer): PositionIndex {
  const q = row.quantified;
  if (q) {
    const { from, to, counter, line, id } = q.loop;
    return {
      kind: 'loop',
      variable: counter!,
      offset: q.offset,
      from: r.text(from!),
      to: r.text(to!),
      fromTerm: r.term(from!),
      toTerm: r.term(to!),
      line,
      loopId: id,
    };
  }
  if (row.fixed !== null) return { kind: 'fixed', index: row.fixed };
  if (row.activeOffset !== null) return { kind: 'activeRelative', offset: row.activeOffset };
  return { kind: 'expression', expression: label, term: r.term(row.idx) };
}

// Soundness: a field is `constrained` only through a recognised check (with all its conditions); `notAnalysed` when
// a check the analysis did not follow reads it; `unconstrained` only when neither applies at this index
function fieldSummary(
  analysis: FunctionAnalysis,
  row: Row,
  field: string,
  sameAs: Row[],
  labels: Map<Row, string>,
  r: Renderer,
): FieldSummary {
  const constrained: FieldEntry[] = row.constraints
    .filter((c) => c.subject.field === field)
    .map((c) => constrainedEntry(c, analysis, row, r));
  if (row.relationFields.has(field) && !constrained.length) constrained.push(...relationEntries(analysis, row, field, r));
  const unanalysed = notAnalysedReason(analysis, row, field);
  const entries: FieldEntry[] = [
    ...constrained,
    ...(unanalysed ? [{ status: 'notAnalysed' as const, reason: unanalysed }] : []),
  ];
  if (entries.length) return { field, entries };
  const checkedAt = sameAs.filter(
    (other) => other.constraints.some((c) => c.subject.field === field) || other.relationFields.has(field),
  );
  return {
    field,
    entries: [
      {
        status: 'unconstrained',
        ...capped(
          'checkedAt',
          checkedAt.map((o) => labels.get(o)!),
        ),
      },
    ],
  };
}

function constrainedEntry(c: FieldConstraint, analysis: FunctionAnalysis, row: Row, r: Renderer): FieldEntry {
  const copiedFrom =
    c.strength === 'copiedFromInput' && hasValue(c) && c.rhs.t === 'intro' ? indexText(c.rhs.idx, analysis.pin) : undefined;
  const projection = c.subject.projection;
  const common = {
    status: 'constrained' as const,
    projection: projectionText(projection, categoryPart(c.subject)),
    projectionSteps: isWhole(projection) ? undefined : projection,
    strength: c.strength,
    copiedFrom,
    ...conditionsOf(c, r, row),
    loops: loopsOf(c),
    source: sourceOf(c),
  };
  return hasValue(c)
    ? { ...common, operator: c.op, value: r.text(c.rhs), valueTerm: r.term(c.rhs) }
    : { ...common, operator: 'in', values: valuesOf(c).map(r.text), valueTerms: valuesOf(c).map(r.term) };
}

function relationEntries(analysis: FunctionAnalysis, row: Row, field: string, r: Renderer): FieldEntry[] {
  const atRow = (idx: SymValue): boolean => key(idx) === key(row.idx) || sameIndex(idx, row.idx, analysis.pin);
  const relations = analysis.constraints.filter(
    (c): c is Extract<Constraint, { category: 'relation' }> =>
      c.category === 'relation' && c.fields.some((f) => f.field === field && atRow(f.idx)),
  );
  return relations.map((c) => ({
    status: 'constrained',
    operator: 'relation',
    value: r.text(c.expression),
    valueTerm: r.term(c.expression),
    strength: 'relation',
    ...conditionsOf(c, r),
    loops: loopsOf(c),
    source: sourceOf(c),
  }));
}

function sameIndex(a: SymValue, b: SymValue, pin: number | null): boolean {
  const la = linearIndex(a, pin);
  const lb = linearIndex(b, pin);
  if (la.kind !== lb.kind || la.offset !== lb.offset) return false;
  return la.kind !== 'symbolic' || (lb.kind === 'symbolic' && key(la.base) === key(lb.base));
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

// The steps applied to the field, written around an empty placeholder: `[1:5]`, `int([1:5])`, `bytes().length`
function projectionText(p: Projection, part: 'categoryId' | 'capability' | undefined): string | undefined {
  if (isWhole(p)) return undefined;
  if (part === 'categoryId') return '[0:32] (category id)';
  if (part === 'capability') return '[32:] (capability)';
  let text = '';
  for (const step of p) {
    if (step.kind === 'range') text = `${text}[${step.from}:${step.to ?? ''}]`;
    else if (step.kind === 'symbolicRange') text = `${text}[symbolic range]`;
    else if (step.kind === 'length') text = `${text}.length`;
    else text = `${step.cast.unsafe ? 'unsafe_' : ''}${step.cast.type}(${text})`;
  }
  return text;
}

function furtherOutputs(analysis: FunctionAnalysis, outputs: PositionSummary[]): FurtherOutputs {
  if (analysis.counts.outputs.max !== null) return { kind: 'none', reason: 'output count bound' };
  const rows = [...analysis.rows.out.values()];
  const fixed = rows.filter((row) => row.fixed !== null && !row.quantified).map((row) => row.fixed!);
  const fromIndex = fixed.length ? Math.max(...fixed) + 1 : 0;
  const unanalysed = [...analysis.notAnalysedFieldsAtUnknownIndex];
  if (unanalysed.length) return { kind: 'notAnalysed', fromIndex, fields: unanalysed };
  const covered = loopCoverage(rows);
  const loopRow = rows.find((row) => row.quantified);
  const reaching = positionsReaching(outputs, Infinity);
  const sameAs = capped('mayBeSameAs', reaching);
  if (covered === undefined || !loopRow?.quantified) return { kind: 'unconstrained', fromIndex, ...sameAs };
  const line = loopRow.quantified.loop.line;
  return covered <= fromIndex
    ? { kind: 'loop', fromIndex: covered, line }
    : { kind: 'unconstrained', fromIndex, loopFrom: covered, line, ...sameAs };
}

// ------------------------------------------------------------------ checks

function signatureCheck(c: Extract<Constraint, { category: 'signature' }>, all: Constraint[], r: Renderer): SignatureCheck {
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
    key: r.text(c.key),
    keyOrigin,
    keyComparison: comparison ? r.text(comparison) : undefined,
    message: c.message ? r.text(c.message) : undefined,
    keyTerm: r.term(c.key),
    signatureTerm: r.term(c.signature),
    messageTerm: c.message ? r.term(c.message) : undefined,
    ...conditionsOf(c, r),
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

function check(expression: SymValue, c: Constraint, r: Renderer, note?: string): Check {
  return {
    expression: r.text(expression),
    expressionTerm: r.term(expression),
    note,
    ...conditionsOf(c, r),
    loops: loopsOf(c),
    source: sourceOf(c),
  };
}

function timeCheck(c: Extract<Constraint, { category: 'timeCheck' }>, r: Renderer): Check {
  const result = check(timeCheckValue(c), c, r);
  return c.timeOp === 'this.age' ? { ...result, sequenceLock: sequenceLock(c.rhs) } : result;
}

// What OP_CHECKSEQUENCEVERIFY enforces for the operand (libauth: opCheckSequenceVerify; BIP68/BIP112)
export function sequenceLock(operand: SymValue): SequenceLock {
  const n = concreteInt(operand);
  if (n === undefined) {
    const reason =
      'the operand is not a literal or constant: the VM compares only its low 16 bits and its type flag, ' +
      'and bit 31 disables the check';
    return { kind: 'notCovered', reason };
  }
  if (n < 0n || n >= 2n ** 39n) return { kind: 'fails' };
  if (n & DISABLE_FLAG) return { kind: 'disabled' };
  const time = (n & TYPE_FLAG) !== 0n;
  const minimum = Number(n & 0xffffn);
  const operandValid = (n & ~(TYPE_FLAG | 0xffffn)) === 0n;
  return {
    kind: 'relative',
    type: time ? 'time' : 'blocks',
    minimum,
    seconds: time ? minimum * 512 : undefined,
    operandValid,
  };
}

const minimumText = (lock: Extract<SequenceLock, { kind: 'relative' }>): string =>
  `${lock.minimum} ${lock.type === 'time' ? 'units of 512 seconds' : 'blocks'}`;

// An operand of `this.age` that does not say what the VM enforces
function sequenceLockObservation(c: Check): Observation[] {
  const lock = c.sequenceLock;
  const problem =
    lock?.kind === 'disabled'
      ? 'has bit 31 set, which disables the check: any sequence number passes'
      : lock?.kind === 'fails'
        ? 'is negative or longer than 5 bytes: the check always fails'
        : lock?.kind === 'relative' && !lock.operandValid
          ? `has bits other than 0-15 and 22 set, which the VM ignores: it enforces at least ${minimumText(lock)}`
          : undefined;
  if (!problem) return [];
  return [
    {
      id: 'sequence-lock-operand',
      message: `the operand of ${c.expression} ${problem}`,
      positions: [],
      details: { check: c.expression },
    },
  ];
}

const DISABLE_FLAG = 1n << 31n;
const TYPE_FLAG = 1n << 22n;

// `tx.time >= x` and `this.age >= x` come from time checks; comparisons with tx.locktime are kept as written
function timeCheckValue(c: Extract<Constraint, { category: 'timeCheck' }>): SymValue {
  return c.timeOp === 'tx.locktime' ? c.rhs : binary('>=', { t: 'nullary', op: c.timeOp }, c.rhs);
}

// Checks on arguments and constants, active-index checks other than the pin, and comparisons of a value with itself
function otherCheck(c: Constraint, analysis: FunctionAnalysis, r: Renderer): Check[] {
  if (c.category === 'other') return [check(c.expression, c, r, c.note)];
  if (c.category !== 'activeIndex') return [];
  const isPin =
    c.op === '==' && isUnconditional(c) && concreteInt(c.rhs) !== undefined && analysis.pin === Number(concreteInt(c.rhs));
  return isPin ? [] : [check(binary(c.op, { t: 'activeIndex' }, c.rhs), c, r)];
}

function sourceOf(c: Constraint): SourceReference {
  const { location, text, via } = c.fact;
  return { ...location, text, via: via.length ? via : undefined };
}

// One entry per loop and way it was handled: an inner loop unrolled once per outer iteration is listed once
function uniqueLoops(analysis: FunctionAnalysis): FunctionSummary['loops'] {
  const seen = new Map<string, FunctionSummary['loops'][number]>();
  for (const { line, handling, iterations, condition } of analysis.loops) {
    const k = JSON.stringify([line, handling, iterations, condition]);
    if (!seen.has(k)) seen.set(k, { line, handling, iterations, condition });
  }
  return [...seen.values()];
}

// One entry per source location and reason; `occurrences` counts the call sites (and helper paths) it stands for
function groupedChecks(checks: InternalAccountedCheck[]): AccountedCheck[] {
  const groups = new Map<string, AccountedCheck>();
  for (const c of checks) {
    const k = `${c.location.file}:${c.location.line}:${c.location.column}|${c.reason}`;
    const known = groups.get(k);
    if (known) known.occurrences = (known.occurrences ?? 1) + 1;
    else groups.set(k, accountedCheck(c));
  }
  return [...groups.values()];
}

function accountedCheck(c: InternalAccountedCheck): AccountedCheck {
  return { reason: c.reason, source: { ...c.location, text: c.text, via: c.via.length ? c.via : undefined } };
}

function definitionsOf(rc: RenderContext): { definitions: Record<string, string>; definitionTerms: Record<string, Term> } {
  const definitions: Record<string, string> = {};
  const definitionTerms: Record<string, Term> = {};
  const table = rc.aliases!;
  // rendering a definition can register more names, so iterate until the table stops growing
  for (let i = 0; i < table.order.length; i++) {
    const name = table.order[i];
    definitions[name] = render(table.definition(name)!, rc, true);
    definitionTerms[name] = toTerm(table.definition(name)!, rc, true);
  }
  return { definitions, definitionTerms };
}

export type { LoopContext };
