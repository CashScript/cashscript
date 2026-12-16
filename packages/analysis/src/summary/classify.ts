// Classification of atoms. A comparison whose one side reads a transaction field (possibly through split, slice,
// .length or a cast) is a field constraint on that input or output; comparisons with tx.inputs.length or
// tx.outputs.length are count checks; checkSig and friends are signature checks; comparisons over several fields
// are relations. Anything that reads a value the interpreter could not follow is not analysed.
import { Atom, atomExpression, disjunctionOf } from './facts.js';
import type { Fact } from './interpreter.js';
import type { CastOperation, ProjectionStep, Strength } from './types.js';
import {
  binary,
  concreteBytes,
  concreteInt,
  FLIPPED,
  IoKind,
  isActiveIndex,
  key,
  linearIndex,
  LoopContext,
  NEGATED,
  some,
  SymValue,
  walk,
} from './values.js';

// What part of a field a comparison is about: the steps applied to the field, in order. No steps: the whole field.
export type { ProjectionStep };
export type Projection = ProjectionStep[];

export interface FieldRef {
  io: IoKind;
  field: string;
  idx: SymValue;
  projection: Projection;
}

export const isWhole = (p: Projection): boolean => p.length === 0;

// The 32-byte category id (`tokenCategory.split(32)[0]`) or the capability byte, else undefined
export function categoryPart(f: FieldRef): 'categoryId' | 'capability' | undefined {
  const [step, ...rest] = f.projection;
  if (f.field !== 'tokenCategory' || rest.length || step?.kind !== 'range') return undefined;
  if (step.from === 0 && step.to === 32) return 'categoryId';
  if (step.from === 32 && step.to === null) return 'capability';
  return undefined;
}

interface ConstraintBase {
  fact: Fact;
  guards: SymValue[];
  loops: LoopContext[];
}

export type FieldConstraint = ConstraintBase & {
  category: 'field';
  subject: FieldRef;
  strength: Strength;
  // the premise of `!A || B`, read as "if A then B"
  when?: SymValue;
} & ({ op: 'in'; values: SymValue[] } | { op: string; rhs: SymValue });

export type SingleFieldConstraint = Extract<FieldConstraint, { rhs: SymValue }>;

export type Constraint =
  | FieldConstraint
  | (ConstraintBase &
      (
        | { category: 'count'; which: 'inputs' | 'outputs'; op: string; rhs: SymValue }
        | { category: 'activeIndex'; op: string; rhs: SymValue }
        | {
            category: 'signature';
            kind: 'checkSig' | 'checkMultiSig' | 'checkDataSig';
            key: SymValue;
            signature: SymValue;
            message?: SymValue;
          }
        | { category: 'relation'; expression: SymValue; fields: FieldRef[] }
        | { category: 'timeCheck'; timeOp: string; rhs: SymValue }
        | { category: 'other'; expression: SymValue; note?: string }
        | { category: 'notAnalysed'; reason: string }
      ));

export const hasValue = (c: FieldConstraint): c is SingleFieldConstraint => c.op !== 'in';
export const valuesOf = (c: FieldConstraint): SymValue[] => (hasValue(c) ? [c.rhs] : c.values);

// ------------------------------------------------------------------ classification

export function classifyFact(fact: Fact, atoms: Atom[]): Constraint[] {
  const base = { fact, guards: fact.guards, loops: fact.loops };
  if (fact.loops.some((loop) => loop.kind === 'dataDependent')) {
    return [
      { ...base, category: 'notAnalysed', reason: 'inside a loop whose number of iterations depends on the transaction' },
    ];
  }
  if (fact.kind === 'timeCheck') {
    const unknown = unknownPart(fact.e) ?? fact.guards.map(unknownPart).find((x) => x);
    if (unknown) return [{ ...base, category: 'notAnalysed', reason: unknown }];
    return [scopeToLoops({ ...base, category: 'timeCheck', timeOp: fact.timeOp ?? '?', rhs: fact.e })];
  }
  return atoms.map((atom) => scopeToLoops(classifyAtom(atom, base)));
}

function classifyAtom(atom: Atom, base: ConstraintBase): Constraint {
  const unknown = atomUnknownPart(atom) ?? base.guards.map(unknownPart).find((x) => x);
  if (unknown) return { ...base, category: 'notAnalysed', reason: unknown };
  if (atom.t === 'false') return { ...base, category: 'other', expression: { t: 'bool', v: false }, note: 'always fails' };
  if (atom.t === 'or') return classifyDisjunction(atom.disjuncts, base);
  if (atom.t === 'predicate') return classifyPredicate(atom.e, atom.negated, base);
  return classifyComparison(atom.op, atom.l, atom.r, base);
}

function classifyPredicate(e: SymValue, negated: boolean, base: ConstraintBase): Constraint {
  if (!negated && e.t === 'call' && (e.fn === 'checkSig' || e.fn === 'checkMultiSig')) {
    return { ...base, category: 'signature', kind: e.fn, key: e.args[1], signature: e.args[0] };
  }
  if (!negated && e.t === 'call' && e.fn === 'checkDataSig') {
    return {
      ...base,
      category: 'signature',
      kind: 'checkDataSig',
      key: e.args[2],
      signature: e.args[0],
      message: e.args[1],
    };
  }
  const expression: SymValue = negated ? { t: 'un', op: '!', e } : e;
  return relationOrOther(expression, base);
}

function classifyComparison(op: string, left: SymValue, right: SymValue, base: ConstraintBase): Constraint {
  // a value compared with itself constrains nothing (or always fails)
  if (key(left) === key(right)) {
    const holds = ['==', '<=', '>='].includes(op);
    return { ...base, category: 'other', expression: binary(op, left, right), note: holds ? 'always true' : 'always fails' };
  }
  let [l, r, o] = [left, right, op];
  for (const which of ['inputs', 'outputs'] as const) {
    if (isCount(r, which) && !isCount(l, which)) [l, r, o] = [r, l, FLIPPED[o]];
    if (isCount(l, which) && !some(r, (x) => isCount(x, which))) return { ...base, category: 'count', which, op: o, rhs: r };
  }
  if (isActiveIndex(r) && !isActiveIndex(l)) [l, r, o] = [r, l, FLIPPED[o]];
  if (isActiveIndex(l) && !hasIntrospection(r)) return { ...base, category: 'activeIndex', op: o, rhs: r };

  let fl = fieldRef(l);
  let fr = fieldRef(r);
  // the subject is an output field rather than an input field, and a whole field rather than a projection
  if (subjectRank(fr) > subjectRank(fl)) {
    [l, r, o] = [r, l, FLIPPED[o]];
    [fl, fr] = [fr, fl];
  }
  // arithmetic over output fields on the other side (`in.amount == out[0].amount + out[1].amount`) is a relation;
  // an output field equal to an expression over other outputs stays a constraint on that output
  const otherSideCombinesOutputs = fl?.io === 'in' && !fr && some(r, (x) => x.t === 'intro' && x.io === 'out');
  if (fl && !otherSideCombinesOutputs)
    return { ...base, category: 'field', subject: fl, op: o, rhs: r, strength: strengthOf(o, r, fl) };
  // a relation keeps the comparison as written
  return relationOrOther(binary(op, left, right), base);
}

function relationOrOther(expression: SymValue, base: ConstraintBase): Constraint {
  if (some(expression, (x) => x.t === 'nullary' && x.op === 'tx.locktime')) {
    return { ...base, category: 'timeCheck', timeOp: 'tx.locktime', rhs: expression };
  }
  if (hasIntrospection(expression)) return { ...base, category: 'relation', expression, fields: fieldsIn(expression) };
  return { ...base, category: 'other', expression };
}

const subjectRank = (f: FieldRef | undefined): number =>
  f ? (f.io === 'out' ? 2 : 1) + (isWhole(f.projection) ? 0.5 : 0) : 0;

// `x == a || x == b` on one field is a one-of; `!A || B` (two comparisons) is read as "if A then B", with B the
// field comparison; any other disjunction is a relation over the fields it mentions
function classifyDisjunction(disjuncts: Atom[][], base: ConstraintBase): Constraint {
  const singles = disjuncts.every((d) => d.length === 1 && d[0].t === 'cmp');
  const parts = singles ? disjuncts.map((d) => classifyAtom(d[0], base)) : [];
  const oneOf = singles ? asOneOf(parts, base) : undefined;
  if (oneOf) return oneOf;
  if (singles && disjuncts.length === 2) {
    const implication = asImplication(disjuncts, parts, base);
    if (implication) return implication;
  }
  const expression = disjunctionOf(disjuncts);
  return { ...base, category: 'relation', expression, fields: fieldsIn(expression) };
}

function asOneOf(parts: Constraint[], base: ConstraintBase): Constraint | undefined {
  const fields = parts.filter((p): p is SingleFieldConstraint => p.category === 'field' && hasValue(p) && p.op === '==');
  if (fields.length !== parts.length) return undefined;
  const subjectKey = fieldKey(fields[0].subject);
  if (fields.some((p) => fieldKey(p.subject) !== subjectKey)) return undefined;
  return {
    ...base,
    category: 'field',
    subject: fields[0].subject,
    op: 'in',
    values: fields.map((p) => p.rhs),
    strength: 'oneOf',
  };
}

function asImplication(disjuncts: Atom[][], parts: Constraint[], base: ConstraintBase): Constraint | undefined {
  const rank = (p: Constraint): number =>
    p.category !== 'field' ? 0 : (p.subject.io === 'out' ? 2 : 1) + (p.op === '==' ? 1 : 0);
  const [consequentIndex, antecedentIndex] = rank(parts[1]) > rank(parts[0]) ? [1, 0] : [0, 1];
  const consequent = parts[consequentIndex];
  const antecedent = disjuncts[antecedentIndex][0];
  if (consequent.category !== 'field' || antecedent.t !== 'cmp') return undefined;
  return { ...consequent, ...base, when: binary(NEGATED[antecedent.op], antecedent.l, antecedent.r) };
}

// `copiedFromInput` only for the bare field on both sides: no cast, no projection
function strengthOf(op: string, rhs: SymValue, subject: FieldRef): Strength {
  if (op === '!=') return 'exclusion';
  if (op !== '==') return 'inequality';
  if (isConstantLike(rhs)) return 'constant';
  const sameField = rhs.t === 'intro' && rhs.io === 'in' && rhs.field === subject.field && isWhole(subject.projection);
  if (sameField) return 'copiedFromInput';
  if (hasFunctionArgument(rhs)) return 'functionArgument';
  return 'expression';
}

// A constraint inside counted loops is kept only if everything it states can be said in terms of values outside the
// loops, plus the counter of the loop whose index it checks (the quantifying loop: then it holds for every index
// the loop visits). Concretely:
//  - its values and conditions mention no counter other than the quantifying one;
//  - the range of the quantifying loop mentions no loop variable (it would differ per iteration of an outer loop);
//  - whether each other loop around it runs (`from < to`, its condition in the summary) mentions no counter other
//    than the quantifying one (an inner loop whose bounds depend on an outer counter that is not quantified would
//    need "for some value of that counter").
// Anything else is not analysed.
function scopeToLoops(c: Constraint): Constraint {
  if (c.category === 'notAnalysed' || !c.loops.length) return c;
  const quantifier = c.category === 'field' ? countedIndexLoop(c.subject.idx, c.loops) : undefined;
  const outOfScope = (v: SymValue | undefined): boolean =>
    v === undefined || some(v, (x) => x.t === 'loopVariable' && !(x.isCounter && x.loop === quantifier));
  const notAnalysed = (reason: string): Constraint => ({
    fact: c.fact,
    guards: c.guards,
    loops: c.loops,
    category: 'notAnalysed',
    reason,
  });
  if ([...constraintValues(c), ...c.guards].some(outOfScope)) {
    return notAnalysed('depends on a loop counter other than through the index it checks');
  }
  if (quantifier && (some(quantifier.from!, isLoopVariable) || some(quantifier.to!, isLoopVariable))) {
    return notAnalysed(`the range of the loop at line ${quantifier.line} depends on an enclosing loop`);
  }
  const unscoped = c.loops.find((loop) => loop !== quantifier && (outOfScope(loop.from) || outOfScope(loop.to)));
  if (unscoped) return notAnalysed(`whether the loop at line ${unscoped.line} runs depends on an enclosing loop`);
  const unknown = c.loops
    .flatMap((loop) => [loop.from, loop.to])
    .map((v) => (v ? unknownPart(v) : undefined))
    .find((x) => x);
  return unknown ? notAnalysed(unknown) : c;
}

const isLoopVariable = (x: SymValue): boolean => x.t === 'loopVariable';

// The counted loop whose counter, plus a constant, is this index
export function countedIndexLoop(idx: SymValue, loops: LoopContext[]): LoopContext | undefined {
  const lin = linearIndex(idx, null);
  if (lin.kind !== 'symbolic' || lin.base.t !== 'loopVariable' || !lin.base.isCounter) return undefined;
  const base = lin.base;
  return loops.find((loop) => loop === base.loop && loop.kind === 'counted');
}

function constraintValues(c: Constraint): SymValue[] {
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

// ------------------------------------------------------------------ field references

// The field a value reads, and the steps applied to it: split and slice (composed into byte ranges when their
// bounds are literals), .length and casts. Anything else around the field makes it no field reference.
export function fieldRef(v: SymValue): FieldRef | undefined {
  const outsideIn: SymValue[] = [];
  let current = v;
  while (
    current.t === 'cast' ||
    current.t === 'split' ||
    current.t === 'slice' ||
    (current.t === 'un' && current.op === '.length')
  ) {
    outsideIn.push(current);
    current = current.e;
  }
  if (current.t !== 'intro') return undefined;
  return { io: current.io, field: current.field, idx: current.idx, projection: projectionOf(outsideIn.reverse()) };
}

// What cashc emits for a cast (packages/cashc/src/generation/utils.ts, compileCast), and whether the result tells
// the operand apart: unsafe casts and most other casts emit nothing (the same bytes, read as the new type); int to
// bytesN emits OP_NUM2BIN (fixed width, injective); int to bool emits OP_0NOTEQUAL (every non-zero number becomes
// 1); bytes to int emits OP_BIN2NUM (several encodings give the same number). A comparison through any cast is
// reported as a constraint on the cast value, never on the field itself.
export function castOperation(v: Extract<SymValue, { t: 'cast' }>): CastOperation {
  const base = { type: v.type, from: v.from, unsafe: v.unsafe };
  const fromBytes = /^bytes\d*$/.test(v.from) || v.from === 'pubkey' || v.from === 'sig' || v.from === 'datasig';
  if (v.unsafe) return { ...base, opcode: null, injective: true };
  if (v.from === 'int' && /^bytes\d+$/.test(v.type)) return { ...base, opcode: 'OP_NUM2BIN', injective: true };
  if (v.from === 'int' && v.type === 'bool') return { ...base, opcode: 'OP_0NOTEQUAL', injective: false };
  if (fromBytes && v.type === 'int') return { ...base, opcode: 'OP_BIN2NUM', injective: false };
  return { ...base, opcode: null, injective: true };
}

function projectionOf(insideOut: SymValue[]): Projection {
  const steps: ProjectionStep[] = [];
  for (const x of insideOut) {
    if (x.t === 'cast') steps.push({ kind: 'cast', cast: castOperation(x) });
    else if (x.t === 'un') steps.push({ kind: 'length' });
    else {
      // consecutive ranges compose into one
      const previous = steps.at(-1)?.kind === 'range' ? (steps.pop() as RangeStep) : undefined;
      steps.push(rangeStep(x, previous));
    }
  }
  return steps;
}

type RangeStep = Extract<ProjectionStep, { kind: 'range' }>;

// A split or slice as a byte range, within the range before it (or the whole field)
function rangeStep(x: SymValue, previous: RangeStep | undefined): ProjectionStep {
  const start = BigInt(previous?.from ?? 0);
  const end = previous?.to === undefined || previous.to === null ? null : BigInt(previous.to);
  const range = (from: bigint, to: bigint | null): ProjectionStep => ({
    kind: 'range',
    from: Number(from),
    to: to === null ? null : Number(to),
  });
  if (x.t === 'split') {
    const at = concreteInt(x.at);
    if (at === undefined) return { kind: 'symbolicRange' };
    return x.part === 0 ? range(start, start + at) : range(start + at, end);
  }
  if (x.t !== 'slice') return { kind: 'symbolicRange' };
  const s = concreteInt(x.s);
  const e = concreteInt(x.end);
  return s === undefined || e === undefined ? { kind: 'symbolicRange' } : range(start + s, start + e);
}

function fieldKey(f: FieldRef): string {
  return `${f.io}|${JSON.stringify(f.projection)}|${f.field}|${key(f.idx)}`;
}

function fieldsIn(v: SymValue): FieldRef[] {
  const out: FieldRef[] = [];
  walk(v, (x) => {
    if (x.t !== 'intro') return true;
    out.push({ io: x.io, field: x.field, idx: x.idx, projection: [] });
    return false;
  });
  return out;
}

// ------------------------------------------------------------------ value properties

export interface Width {
  bytes: number;
  // false when the width is only a declared type the VM does not check: a constructor parameter, or a function
  // argument when the compiler does not enforce function parameter types
  checked: boolean;
}

// Byte width of a value when it can be told statically
export function width(v: SymValue, argumentTypesEnforced: boolean): Width | null {
  const c = concreteBytes(v);
  if (c !== undefined) return { bytes: c.length / 2, checked: true };
  switch (v.t) {
    case 'param': {
      const m = /^bytes(\d+)$/.exec(v.type) ?? (v.type === 'pubkey' ? [, '33'] : null);
      return m ? { bytes: Number(m[1]), checked: v.kind === 'argument' && argumentTypesEnforced } : null;
    }
    case 'bin': {
      const a = v.op === '+' ? width(v.l, argumentTypesEnforced) : null;
      const b = v.op === '+' ? width(v.r, argumentTypesEnforced) : null;
      return a && b ? { bytes: a.bytes + b.bytes, checked: a.checked && b.checked } : null;
    }
    case 'split': {
      const at = concreteInt(v.at);
      if (at === undefined) return null;
      if (v.part === 0) return { bytes: Number(at), checked: true };
      const whole = width(v.e, argumentTypesEnforced);
      return whole ? { bytes: whole.bytes - Number(at), checked: whole.checked } : null;
    }
    case 'slice': {
      const s = concreteInt(v.s);
      const e = concreteInt(v.end);
      return s !== undefined && e !== undefined ? { bytes: Number(e - s), checked: true } : null;
    }
    case 'cast': {
      // only OP_NUM2BIN fixes a width; every other cast leaves the bytes (and their length) as they are
      const m = /^bytes(\d+)$/.exec(v.type);
      if (castOperation(v).opcode === 'OP_NUM2BIN') return { bytes: Number(m![1]), checked: true };
      const inner = width(v.e, argumentTypesEnforced);
      if (inner) return inner;
      return m ? { bytes: Number(m[1]), checked: false } : null;
    }
    case 'call':
      return callWidth(v);
    default:
      return null;
  }
}

function callWidth(v: Extract<SymValue, { t: 'call' }>): Width | null {
  if (v.fn === 'hash256' || v.fn === 'sha256') return { bytes: 32, checked: true };
  if (v.fn === 'hash160' || v.fn === 'ripemd160' || v.fn === 'sha1') return { bytes: 20, checked: true };
  const size = v.fn === 'toPaddedBytes' ? concreteInt(v.args[1]) : undefined;
  return size !== undefined ? { bytes: Number(size), checked: true } : null;
}

// category + 0x01 (mutable) or + 0x02 (minting)
export function capabilityOf(v: SymValue): 'mutable' | 'minting' | null {
  const byte = v.t === 'bin' && v.op === '+' ? concreteBytes(v.r) : undefined;
  const whole = concreteBytes(v);
  const last = byte ?? (whole?.length === 66 ? whole.slice(64) : undefined);
  if (last === '01') return 'mutable';
  if (last === '02') return 'minting';
  return null;
}

export const isNoToken = (v: SymValue | undefined): boolean => v !== undefined && concreteBytes(v) === '';

const hasIntrospection = (v: SymValue): boolean => some(v, (x) => x.t === 'intro');
export const hasFunctionArgument = (v: SymValue): boolean => some(v, (x) => x.t === 'param' && x.kind === 'argument');
export const readsOutput = (v: SymValue): boolean => some(v, (x) => x.t === 'intro' && x.io === 'out');

// literals, constants, constructor parameters and pure combinations of them
export const isConstantLike = (v: SymValue): boolean =>
  !some(
    v,
    (x) =>
      ['intro', 'nullary', 'activeIndex', 'loopVariable', 'loopResult', 'opaque', 'splitTuple', 'valueTuple'].includes(
        x.t,
      ) ||
      (x.t === 'param' && x.kind === 'argument'),
  );

const isCount = (v: SymValue, which: 'inputs' | 'outputs'): boolean => v.t === 'nullary' && v.op === `tx.${which}.length`;

// Why a value cannot be reported as a constraint, if it cannot: a value not followed, a variable after a loop, or a
// loop-carried variable inside a loop (its value differs per iteration)
export function unknownPart(v: SymValue): string | undefined {
  let reason: string | undefined;
  some(v, (x) => {
    if (x.t === 'opaque') reason = `${x.why}: ${x.text}`;
    if (x.t === 'loopResult') reason = `depends on ${x.name} after the loop at line ${x.loop.line}`;
    if (x.t === 'loopVariable' && !x.isCounter)
      reason = `depends on ${x.name}, which changes from one iteration of the loop at line ${x.loop.line} to the next`;
    return reason !== undefined;
  });
  return reason;
}

function atomUnknownPart(atom: Atom): string | undefined {
  if (atom.t === 'cmp') return unknownPart(atom.l) ?? unknownPart(atom.r);
  if (atom.t === 'predicate') return unknownPart(atom.e);
  if (atom.t === 'or') return unknownPart(atomExpression(atom));
  return undefined;
}
