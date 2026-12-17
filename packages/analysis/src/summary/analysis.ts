// One contract function, analysed: evaluate it symbolically, classify every fact, arrange the constraints per input
// and output index, and account for every check the function contains. This is the internal form;
// summary-output.ts turns it into the public, rendered summary.
import { ContractNode, FunctionDefinitionNode } from 'cashc/dist/frontend.js';
import { classifyFact, Constraint, countedIndexLoop, FieldConstraint, unknownPart, valuesOf } from './classify.js';
import { atomsOf, prepareFacts } from './facts.js';
import { AnalysisLimits, Fact, Interpreter, Skipped, SourceLocation, SourceUnit } from './interpreter.js';
import { LoopInfo } from './loops.js';
import { occurrencesIn } from './occurrences.js';
import { concreteInt, IoKind, key, linearIndex, LoopContext, negate, SymValue, walk } from './values.js';

export interface Row {
  io: IoKind;
  idx: SymValue;
  // a fixed index (after substituting a pinned active input index), or an offset from the unpinned active index
  fixed: number | null;
  activeOffset: number | null;
  // a row for every index `counter + offset` a counted loop visits
  quantified: { loop: LoopContext; offset: number } | null;
  constraints: FieldConstraint[];
  relationFields: Set<string>;
  read: Set<string>;
  // fields that a not-analysed check reads at this index
  notAnalysedFields: Set<string>;
}

export interface CountAnalysis {
  exact: bigint | null;
  min: bigint | null;
  max: bigint | null;
  // count checks not folded into the bounds: symbolic, conditional, or an operator the bounds do not model (!=)
  other: Extract<Constraint, { category: 'count' }>[];
}

export interface AccountedCheck {
  location: SourceLocation;
  text: string;
  reason: string;
  via: string[];
}

export interface Accounting {
  // checks counted from the AST: requires and time checks per call site, recursive calls
  checks: number;
  analysed: number;
  notAnalysed: AccountedCheck[];
  unreachable: AccountedCheck[];
  // false when a check was neither evaluated nor registered by the interpreter (a bug in the analysis): it is then
  // listed as not analysed, so the summary stays sound, and the tests fail
  complete: boolean;
}

export interface FunctionAnalysis {
  unit: SourceUnit;
  contract: ContractNode;
  definition: FunctionDefinitionNode;
  pin: number | null;
  activeSet: number[] | null;
  constraints: Constraint[];
  rows: { in: Map<string, Row>; out: Map<string, Row> };
  counts: { inputs: CountAnalysis; outputs: CountAnalysis };
  // fields of outputs that a not-analysed check reads at an index it could not determine
  notAnalysedFieldsAtUnknownIndex: Set<string>;
  accounting: Accounting;
  loops: LoopInfo[];
  controlPaths: bigint;
  budgetExceeded: boolean;
  work: number;
}

export function analyseFunction(
  unit: SourceUnit,
  contract: ContractNode,
  definition: FunctionDefinitionNode,
  limits?: AnalysisLimits,
): FunctionAnalysis {
  const interpreter = new Interpreter(unit, definition, limits);
  contract.parameters.forEach((p) =>
    interpreter.declare(p.name, { t: 'param', name: p.name, kind: 'constructor', type: String(p.type) }),
  );
  definition.parameters.forEach((p) =>
    interpreter.declare(p.name, { t: 'param', name: p.name, kind: 'argument', type: String(p.type) }),
  );
  const controlPaths = interpreter.executeBlock(definition.body);

  const { feasible, infeasible } = prepareFacts(interpreter.facts);
  const constraints = feasible.flatMap((fact) => classifyFact(fact, atomsOf(fact.e)));
  const pin = activePin(constraints);
  const rows = buildRows(constraints, pin);
  const atUnknownIndex = notAnalysedFieldsAtUnknownIndex(constraints, pin);
  markSkippedReads(interpreter.skipped, rows, atUnknownIndex, pin);
  return {
    unit,
    contract,
    definition,
    pin,
    activeSet: activeSet(constraints),
    constraints,
    rows,
    counts: { inputs: countBounds(constraints, 'inputs'), outputs: countBounds(constraints, 'outputs') },
    notAnalysedFieldsAtUnknownIndex: atUnknownIndex,
    accounting: account(definition, interpreter, feasible, infeasible, constraints),
    loops: interpreter.loops,
    controlPaths,
    budgetExceeded: interpreter.exhausted,
    work: interpreter.work,
  };
}

export const isUnconditional = (c: Constraint): boolean =>
  c.guards.length === 0 && c.loops.length === 0 && !(c.category === 'field' && c.when);

function activePin(constraints: Constraint[]): number | null {
  for (const c of constraints) {
    if (c.category !== 'activeIndex' || c.op !== '==' || !isUnconditional(c)) continue;
    const value = concreteInt(c.rhs);
    if (value !== undefined) return Number(value);
  }
  return null;
}

// `this.activeInputIndex == a || this.activeInputIndex == b`, unconditional
function activeSet(constraints: Constraint[]): number[] | null {
  for (const c of constraints) {
    if ((c.category === 'relation' || c.category === 'other') && isUnconditional(c)) {
      const indices = activeIndexDisjunction(c.expression);
      if (indices) return indices;
    }
  }
  return null;
}

function activeIndexDisjunction(e: SymValue): number[] | null {
  if (e.t === 'bin' && e.op === '||') {
    const l = activeIndexDisjunction(e.l);
    const r = activeIndexDisjunction(e.r);
    return l && r ? [...l, ...r] : null;
  }
  if (e.t !== 'bin' || e.op !== '==') return null;
  const value = e.l.t === 'activeIndex' ? concreteInt(e.r) : e.r.t === 'activeIndex' ? concreteInt(e.l) : undefined;
  return value === undefined ? null : [Number(value)];
}

// ------------------------------------------------------------------ rows per input and output index

function buildRows(constraints: Constraint[], pin: number | null): FunctionAnalysis['rows'] {
  const rows = { in: new Map<string, Row>(), out: new Map<string, Row>() };
  const rowFor = (io: IoKind, idx: SymValue, loops: LoopContext[]): Row => {
    const quantifiedLoop = countedIndexLoop(idx, loops);
    const k = rowKey(idx, pin, quantifiedLoop);
    const existing = rows[io].get(k);
    if (existing) return existing;
    const row = newRow(io, idx, pin, quantifiedLoop);
    rows[io].set(k, row);
    return row;
  };

  for (const c of constraints) {
    if (c.category === 'field') rowFor(c.subject.io, c.subject.idx, c.loops).constraints.push(c);
    if (c.category === 'relation') c.fields.forEach((f) => rowFor(f.io, f.idx, c.loops).relationFields.add(f.field));
  }
  for (const m of [rows.in, rows.out]) for (const row of m.values()) row.constraints = mergeComplementary(row.constraints);
  for (const c of constraints) {
    const reads = c.category === 'notAnalysed' ? [c.fact.e, ...c.guards] : readValues(c);
    for (const v of reads) {
      walk(v, (x) => {
        if (x.t !== 'intro' || unknownPart(x.idx)) return true;
        const lin = linearIndex(x.idx, pin);
        if (c.category !== 'notAnalysed') rowFor(x.io, x.idx, c.loops).read.add(x.field);
        else if (lin.kind !== 'symbolic') rowFor(x.io, x.idx, []).notAnalysedFields.add(x.field);
        return true;
      });
    }
  }
  return rows;
}

// Rows are keyed by the index in normal form: a constant (with a pinned active input index substituted), the active
// input index plus a constant, or another base plus a constant; so `out[0]` and `out[this.activeInputIndex]` under
// a pin of 0, or `this.activeInputIndex + 1` and `1 + this.activeInputIndex`, are one row
function rowKey(idx: SymValue, pin: number | null, quantifiedLoop: LoopContext | undefined): string {
  const lin = linearIndex(idx, pin);
  const base = lin.kind === 'constant' ? 'constant' : lin.kind === 'active' ? 'active' : key(lin.base);
  return `${base}${lin.offset >= 0n ? '+' : ''}${lin.offset}${quantifiedLoop ? `@loop${quantifiedLoop.id}` : ''}`;
}

function newRow(io: IoKind, idx: SymValue, pin: number | null, quantifiedLoop: LoopContext | undefined): Row {
  const lin = linearIndex(idx, pin);
  return {
    io,
    idx,
    fixed: lin.kind === 'constant' ? Number(lin.offset) : null,
    activeOffset: lin.kind === 'active' ? Number(lin.offset) : null,
    quantified: quantifiedLoop ? { loop: quantifiedLoop, offset: Number(lin.offset) } : null,
    constraints: [],
    relationFields: new Set(),
    read: new Set(),
    notAnalysedFields: new Set(),
  };
}

// Everything a classified constraint reads other than its subject: values, conditions
function readValues(c: Constraint): SymValue[] {
  const values: SymValue[] = [...c.guards];
  if (c.category === 'field') values.push(...valuesOf(c), ...(c.when ? [c.when] : []));
  if (c.category === 'count' || c.category === 'activeIndex' || c.category === 'timeCheck') values.push(c.rhs);
  if (c.category === 'other') values.push(c.expression);
  if (c.category === 'signature') values.push(c.key, c.signature, ...(c.message ? [c.message] : []));
  return values;
}

// The same constraint under [..g..] and under [..!g..], everything else equal, holds without g
function mergeComplementary(constraints: FieldConstraint[]): FieldConstraint[] {
  let list = constraints;
  for (let changed = true; changed;) {
    changed = false;
    outer: for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const merged = mergePair(list[i], list[j]);
        if (!merged) continue;
        list = [...list.slice(0, i), merged, ...list.slice(i + 1, j), ...list.slice(j + 1)];
        changed = true;
        break outer;
      }
    }
  }
  return list;
}

function mergePair(a: FieldConstraint, b: FieldConstraint): FieldConstraint | undefined {
  if (constraintSignature(a) !== constraintSignature(b) || a.guards.length !== b.guards.length || !a.guards.length)
    return undefined;
  const differing = a.guards.map((g, i) => (key(g) === key(b.guards[i]) ? -1 : i)).filter((i) => i >= 0);
  if (differing.length !== 1) return undefined;
  const i = differing[0];
  if (key(negate(a.guards[i])) !== key(b.guards[i])) return undefined;
  return { ...a, guards: a.guards.filter((_g, x) => x !== i) };
}

function constraintSignature(c: FieldConstraint): string {
  const values = valuesOf(c).map(key).join(',');
  const loops = c.loops.map((l) => l.id).join(',');
  const { io, field, projection, idx } = c.subject;
  return [io, field, JSON.stringify(projection), key(idx), c.op, values, c.when ? key(c.when) : '', loops].join('|');
}

// ------------------------------------------------------------------ counts

function countBounds(constraints: Constraint[], which: 'inputs' | 'outputs'): CountAnalysis {
  const result: CountAnalysis = { exact: null, min: null, max: null, other: [] };
  for (const c of constraints) {
    if (c.category !== 'count' || c.which !== which) continue;
    const value = concreteInt(c.rhs);
    if (!isUnconditional(c) || value === undefined || !applyBound(result, c.op, value)) result.other.push(c);
  }
  if (result.exact !== null) result.min = result.max = result.exact;
  return result;
}

// Folds `count op value` into the bounds; returns false for an operator the bounds cannot express (!=)
function applyBound(result: CountAnalysis, op: string, value: bigint): boolean {
  const lower = (n: bigint): void => void (result.min = result.min === null || n > result.min ? n : result.min);
  const upper = (n: bigint): void => void (result.max = result.max === null || n < result.max ? n : result.max);
  if (op === '==') result.exact = value;
  else if (op === '<=') upper(value);
  else if (op === '<') upper(value - 1n);
  else if (op === '>=') lower(value);
  else if (op === '>') lower(value + 1n);
  else return false;
  return true;
}

// ------------------------------------------------------------------ not-analysed fields at unknown indices

function notAnalysedFieldsAtUnknownIndex(constraints: Constraint[], pin: number | null): Set<string> {
  const fields = new Set<string>();
  for (const c of constraints) {
    if (c.category !== 'notAnalysed') continue;
    walk(c.fact.e, (x) => {
      if (x.t === 'intro' && x.io === 'out' && (unknownPart(x.idx) || linearIndex(x.idx, pin).kind === 'symbolic'))
        fields.add(x.field);
      return true;
    });
  }
  return fields;
}

// The fields read by checks the interpreter did not evaluate (helpers nested too deep, unsupported statements):
// at a literal index they show as not analysed in that row, at any other index of an output in the outputs trailer
function markSkippedReads(
  skipped: Skipped[],
  rows: FunctionAnalysis['rows'],
  atUnknownIndex: Set<string>,
  pin: number | null,
): void {
  for (const read of skipped.filter((s) => s.status === 'notAnalysed').flatMap((s) => s.reads)) {
    if (read.index === null) {
      if (read.io === 'out') atUnknownIndex.add(read.field);
      continue;
    }
    const idx: SymValue = { t: 'int', v: BigInt(read.index) };
    const k = rowKey(idx, pin, undefined);
    const row = rows[read.io].get(k) ?? newRow(read.io, idx, pin, undefined);
    rows[read.io].set(k, row);
    row.notAnalysedFields.add(read.field);
  }
}

// ------------------------------------------------------------------ accounting

// Every check counted from the AST ends up analysed, not analysed, or unreachable, with its source. A check whose
// facts were all classified is analysed; one with a not-analysed fact, or registered as not analysed by the
// interpreter, is not analysed; one the interpreter registered as unreachable, or whose every path is infeasible,
// is unreachable. A check in none of these is a bug: it is listed as not analysed and `complete` is false.
function account(
  definition: FunctionDefinitionNode,
  interpreter: Interpreter,
  feasible: Fact[],
  infeasible: Fact[],
  constraints: Constraint[],
): Accounting {
  const oracle = occurrencesIn(definition.body, [], [definition]);
  const reached = new Set(feasible.map((f) => f.occurrence));
  const failed = new Map<string, { fact: Fact; reason: string }>();
  for (const c of constraints)
    if (c.category === 'notAnalysed' && !failed.has(c.fact.occurrence))
      failed.set(c.fact.occurrence, { fact: c.fact, reason: c.reason });
  const skippedNotAnalysed = new Map(
    interpreter.skipped.filter((s) => s.status === 'notAnalysed').map((s) => [s.occurrence, s]),
  );
  const skippedUnreachable = new Map(
    interpreter.skipped.filter((s) => s.status === 'unreachable').map((s) => [s.occurrence, s]),
  );
  const pruned = new Map(infeasible.map((f) => [f.occurrence, f]));

  const accounting: Accounting = { checks: oracle.length, analysed: 0, notAnalysed: [], unreachable: [], complete: true };
  for (const occurrence of oracle) {
    const via = occurrence.chain.map((call) => `${call.identifier.name}()`);
    const fromFact = (f: Fact, reason: string): AccountedCheck => ({ location: f.location, text: f.text, reason, via });
    const failure = failed.get(occurrence.key);
    const skipNA = skippedNotAnalysed.get(occurrence.key);
    if (failure) accounting.notAnalysed.push(fromFact(failure.fact, failure.reason));
    else if (skipNA)
      accounting.notAnalysed.push({ location: skipNA.location, text: skipNA.text, reason: skipNA.reason, via });
    else if (reached.has(occurrence.key)) accounting.analysed++;
    else if (skippedUnreachable.has(occurrence.key)) {
      const s = skippedUnreachable.get(occurrence.key)!;
      accounting.unreachable.push({ location: s.location, text: s.text, reason: s.reason, via });
    } else if (pruned.has(occurrence.key))
      accounting.unreachable.push(fromFact(pruned.get(occurrence.key)!, 'its path conditions contradict each other'));
    else {
      accounting.complete = false;
      const source = interpreter.sourceOf(occurrence.chain);
      const location = interpreter.location(occurrence.node, source);
      const text = interpreter.checkText(occurrence.node, source);
      accounting.notAnalysed.push({ location, text, reason: 'not reached by the analysis (internal error)', via });
    }
  }
  return accounting;
}
