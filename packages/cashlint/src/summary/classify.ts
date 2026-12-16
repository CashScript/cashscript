// Classification of atoms. A comparison whose one side reads a transaction field (possibly through split, slice,
// .length or a cast) is a field constraint on that input or output; comparisons with tx.inputs.length or
// tx.outputs.length are count checks; checkSig and friends are signature checks; comparisons over several fields
// are relations. Anything that reads a value the interpreter could not follow is not analysed.
import { Atom, atomExpression, disjunctionOf } from './facts.js';
import type { Fact } from './interpreter.js';
import type { Strength } from './types.js';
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

export type Projection =
  | { kind: 'whole' }
  | { kind: 'categoryId' }
  | { kind: 'capability' }
  | { kind: 'range'; from: number; to: number | null }
  // the length of the whole field, or of a range of it
  | { kind: 'length'; of?: { from: number; to: number | null } }
  | { kind: 'symbolic' };

export interface FieldRef {
  io: IoKind;
  field: string;
  idx: SymValue;
  projection: Projection;
  asInt: boolean;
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
        | { category: 'signature'; kind: 'checkSig' | 'checkMultiSig' | 'checkDataSig'; key: SymValue; message?: SymValue }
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
    return [quantifiable({ ...base, category: 'timeCheck', timeOp: fact.timeOp ?? '?', rhs: fact.e })];
  }
  return atoms.map((atom) => quantifiable(classifyAtom(atom, base)));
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
  if (!negated && e.t === 'call' && e.fn === 'checkSig')
    return { ...base, category: 'signature', kind: 'checkSig', key: e.args[1] };
  if (!negated && e.t === 'call' && e.fn === 'checkMultiSig') {
    return { ...base, category: 'signature', kind: 'checkMultiSig', key: e.args[1] };
  }
  if (!negated && e.t === 'call' && e.fn === 'checkDataSig') {
    return { ...base, category: 'signature', kind: 'checkDataSig', key: e.args[2], message: e.args[1] };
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
  f ? (f.io === 'out' ? 2 : 1) + (f.projection.kind === 'whole' ? 0.5 : 0) : 0;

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

function strengthOf(op: string, rhs: SymValue, subject: FieldRef): Strength {
  if (op === '!=') return 'exclusion';
  if (op !== '==') return 'inequality';
  if (isConstantLike(rhs)) return 'constant';
  const source = fieldRef(rhs);
  const sameField =
    source?.io === 'in' &&
    source.field === subject.field &&
    source.projection.kind === 'whole' &&
    subject.projection.kind === 'whole';
  if (sameField) return 'copiedFromInput';
  if (hasFunctionArgument(rhs)) return 'functionArgument';
  return 'expression';
}

// A constraint inside counted loops is kept only if it does not depend on a counter, or if it is about the field
// at index `counter + k` (then it holds for every index the loop visits); any other use of a counter is not analysed
function quantifiable(c: Constraint): Constraint {
  const counters = c.loops.filter((loop) => loop.kind === 'counted').map((loop) => loop.counter);
  if (!counters.length || c.category === 'notAnalysed') return c;
  const quantifiedBy = c.category === 'field' ? countedIndexLoop(c.subject.idx, c.loops) : undefined;
  const others = counters.filter((counter) => counter !== quantifiedBy?.counter);
  const mentionsOther = (v: SymValue): boolean =>
    some(v, (x) => x.t === 'loopVariable' && x.isCounter && others.includes(x.name) && c.loops.includes(x.loop));
  const values = [...constraintValues(c), ...c.guards];
  if (!values.some(mentionsOther)) return c;
  return {
    fact: c.fact,
    guards: c.guards,
    loops: c.loops,
    category: 'notAnalysed',
    reason: 'depends on a loop counter other than through the index it checks',
  };
}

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
      return [c.key, ...(c.message ? [c.message] : [])];
    case 'relation':
    case 'other':
      return [c.expression];
    default:
      return [];
  }
}

// ------------------------------------------------------------------ field references

export function fieldRef(v: SymValue): FieldRef | undefined {
  const steps: ProjectionStep[] = [];
  let current = v;
  let asInt = false;
  let isLength = false;
  for (;;) {
    if (current.t === 'cast') {
      if (current.type === 'int') asInt = true;
      current = current.e;
    } else if (current.t === 'split') {
      steps.unshift({ k: 'split', at: current.at, part: current.part });
      current = current.e;
    } else if (current.t === 'slice') {
      steps.unshift({ k: 'slice', s: current.s, e: current.end });
      current = current.e;
    } else if (current.t === 'un' && current.op === '.length' && !steps.length && !isLength && !asInt) {
      isLength = true;
      current = current.e;
    } else break;
  }
  if (current.t !== 'intro') return undefined;
  const projection = isLength ? lengthOf(composeProjection(steps, current.field)) : composeProjection(steps, current.field);
  return { io: current.io, field: current.field, idx: current.idx, projection, asInt };
}

type ProjectionStep = { k: 'split'; at: SymValue; part: number } | { k: 'slice'; s: SymValue; e: SymValue };

function lengthOf(p: Projection): Projection {
  if (p.kind === 'whole') return { kind: 'length' };
  if (p.kind === 'range') return { kind: 'length', of: { from: p.from, to: p.to } };
  if (p.kind === 'categoryId') return { kind: 'length', of: { from: 0, to: 32 } };
  if (p.kind === 'capability') return { kind: 'length', of: { from: 32, to: null } };
  return { kind: 'symbolic' };
}

function composeProjection(steps: ProjectionStep[], field: string): Projection {
  let from = 0n;
  let to: bigint | null = null;
  for (const step of steps) {
    if (step.k === 'split') {
      const at = concreteInt(step.at);
      if (at === undefined) return { kind: 'symbolic' };
      if (step.part === 0) to = from + at;
      else from = from + at;
    } else {
      const s = concreteInt(step.s);
      const e = concreteInt(step.e);
      if (s === undefined || e === undefined) return { kind: 'symbolic' };
      to = from + e;
      from = from + s;
    }
  }
  if (from === 0n && to === null) return { kind: 'whole' };
  if (field === 'tokenCategory' && from === 0n && to === 32n) return { kind: 'categoryId' };
  if (field === 'tokenCategory' && from === 32n && to === null) return { kind: 'capability' };
  return { kind: 'range', from: Number(from), to: to === null ? null : Number(to) };
}

function fieldKey(f: FieldRef): string {
  return `${f.io}|${JSON.stringify(f.projection)}|${f.field}|${f.asInt}|${key(f.idx)}`;
}

function fieldsIn(v: SymValue): FieldRef[] {
  const out: FieldRef[] = [];
  walk(v, (x) => {
    if (x.t !== 'intro') return true;
    out.push({ io: x.io, field: x.field, idx: x.idx, projection: { kind: 'whole' }, asInt: false });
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
      const m = /^bytes(\d+)$/.exec(v.type);
      // unsafe casts do not check the length
      return m ? { bytes: Number(m[1]), checked: !v.unsafe } : width(v.e, argumentTypesEnforced);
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
