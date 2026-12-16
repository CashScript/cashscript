// From facts (one per require reached) to atoms: `a && b` gives two atoms, `a || b` one disjunction, `!` is
// pushed inwards. Before that, a fact whose index or whole comparison side depends on an `ite` (a variable
// assigned in a branch) is split into one copy per branch, with the branch condition as an extra guard.
import type { Fact } from './interpreter.js';
import {
  binary,
  children,
  COMPARISONS,
  concreteBool,
  ifThenElse,
  key,
  NEGATED,
  negate,
  SymValue,
  walk,
  withAlias,
} from './values.js';

export type Atom =
  | { t: 'cmp'; op: string; l: SymValue; r: SymValue }
  | { t: 'predicate'; e: SymValue; negated: boolean }
  | { t: 'or'; disjuncts: Atom[][] }
  | { t: 'false' };

const MAX_SPLIT_DEPTH = 4;

// The facts after splitting on branch values, with duplicate guards removed; facts whose guards contradict each
// other are returned separately (their checks are unreachable on those paths)
export function prepareFacts(facts: Fact[]): { feasible: Fact[]; infeasible: Fact[] } {
  const split = facts.flatMap((fact) => splitOnBranchValues(fact)).map(dedupeGuards);
  return { feasible: split.filter(isFeasible), infeasible: split.filter((f) => !isFeasible(f)) };
}

// Only ite values that decide an index, or that are a whole side of a comparison, are split; an ite buried in
// arithmetic stays an ite (rendered `c ? a : b`), so unrolled loops do not multiply the facts
function splitOnBranchValues(fact: Fact, depth = 0): Fact[] {
  const branchValue = findDecidingIte(fact.e);
  if (!branchValue || branchValue.t !== 'ite' || depth >= MAX_SPLIT_DEPTH) return [fact];
  const withBranch = (value: SymValue, guard: SymValue): Fact => ({
    ...fact,
    e: substitute(fact.e, branchValue, value),
    guards: [...fact.guards, guard],
  });
  return [
    ...splitOnBranchValues(withBranch(branchValue.a, branchValue.c), depth + 1),
    ...splitOnBranchValues(withBranch(branchValue.b, negate(branchValue.c)), depth + 1),
  ];
}

function findDecidingIte(e: SymValue): SymValue | undefined {
  if (e.t === 'bin' && COMPARISONS.has(e.op)) {
    const side = [e.l, e.r].find((s) => s.t === 'ite');
    if (side) return side;
  }
  let found: SymValue | undefined;
  walk(e, (x) => {
    if (found) return false;
    if (x.t === 'intro') {
      walk(x.idx, (y) => {
        if (!found && y.t === 'ite') found = y;
      });
    }
    return true;
  });
  return found;
}

// Replace every occurrence of `target` (by canonical key) and rebuild only the nodes that changed, keeping aliases
function substitute(
  v: SymValue,
  target: SymValue,
  replacement: SymValue,
  targetKey = key(target),
  done = new Map<SymValue, SymValue>(),
): SymValue {
  const known = done.get(v);
  if (known) return known;
  let result = v;
  if (key(v) === targetKey) result = replacement;
  else {
    const kids = children(v);
    const mapped = kids.map((child) => substitute(child, target, replacement, targetKey, done));
    if (!mapped.every((child, i) => child === kids[i])) {
      const rebuilt = rebuild(v, mapped);
      result = v.alias ? withAlias(rebuilt, v.alias, v.aliasInHelper) : rebuilt;
    }
  }
  done.set(v, result);
  return result;
}

function rebuild(v: SymValue, mapped: SymValue[]): SymValue {
  switch (v.t) {
    case 'intro':
      return { ...v, idx: mapped[0] };
    case 'un':
    case 'cast':
      return { ...v, e: mapped[0] };
    case 'bin':
      return binary(v.op, mapped[0], mapped[1]);
    case 'split':
      return { ...v, e: mapped[0], at: mapped[1] };
    case 'slice':
      return { ...v, e: mapped[0], s: mapped[1], end: mapped[2] };
    case 'call':
    case 'new':
      return { ...v, args: mapped };
    case 'array':
      return { ...v, els: mapped };
    case 'ite':
      return ifThenElse(mapped[0], mapped[1], mapped[2]);
    default:
      return v;
  }
}

function dedupeGuards(fact: Fact): Fact {
  const seen = new Set<string>();
  const guards = fact.guards.filter((g) => {
    if (concreteBool(g) === true) return false;
    const k = key(g);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { ...fact, guards };
}

// Infeasible: a guard together with its negation, or a guard that folds to false (compared by canonical key)
function isFeasible(fact: Fact): boolean {
  const keys = new Set(fact.guards.map(key));
  return !fact.guards.some((g) => keys.has(key(negate(g))) || concreteBool(g) === false);
}

export function atomsOf(e: SymValue, negated = false): Atom[] {
  if (e.t === 'bin' && (e.op === '&&' || e.op === '||')) {
    // an operand kept as a constant (the other one may fail, so nothing was folded) is read as written
    if (concreteBool(e.l) !== undefined || concreteBool(e.r) !== undefined) return [{ t: 'predicate', e, negated }];
    const isConjunction = (e.op === '&&') !== negated;
    const l = atomsOf(e.l, negated);
    const r = atomsOf(e.r, negated);
    return isConjunction ? [...l, ...r] : [{ t: 'or', disjuncts: [...disjunctsOf(l), ...disjunctsOf(r)] }];
  }
  if (e.t === 'un' && e.op === '!') return atomsOf(e.e, !negated);
  if (e.t === 'bool') return e.v !== negated ? [] : [{ t: 'false' }];
  if (e.t === 'bin' && COMPARISONS.has(e.op)) return [{ t: 'cmp', op: negated ? NEGATED[e.op] : e.op, l: e.l, r: e.r }];
  if (e.t === 'call' && e.fn === 'within' && e.args.length === 3) {
    const [x, low, high] = e.args;
    return atomsOf(binary('&&', binary('>=', x, low), binary('<', x, high)), negated);
  }
  return [{ t: 'predicate', e, negated }];
}

function disjunctsOf(atoms: Atom[]): Atom[][] {
  if (atoms.length === 1 && atoms[0].t === 'or') return atoms[0].disjuncts;
  return [atoms];
}

// The expression an atom stands for, and a disjunction of conjunctions back as one expression
export function atomExpression(atom: Atom): SymValue {
  if (atom.t === 'cmp') return binary(atom.op, atom.l, atom.r);
  if (atom.t === 'predicate') return atom.negated ? { t: 'un', op: '!', e: atom.e } : atom.e;
  if (atom.t === 'false') return { t: 'bool', v: false };
  return disjunctionOf(atom.disjuncts);
}

export function disjunctionOf(disjuncts: Atom[][]): SymValue {
  return disjuncts
    .map((d) => d.map(atomExpression).reduce((a, b) => binary('&&', a, b)))
    .reduce((a, b) => binary('||', a, b));
}
