// Symbolic values: what the interpreter binds variables to and what constraints are made of. A value is a small
// expression tree over literals, constants, parameters and transaction introspection. Locals keep their name as
// an `alias`, so rendering can show `amount` and explain it once instead of repeating its definition.
//
// Two different things are derived from a value and must never be confused:
//  - its canonical key (`key`), the full structure with full literals, used for every equality comparison;
//  - its rendering (`render`), CashScript-like text with full literals (the text output shortens them).

export type IoKind = 'in' | 'out';

export const OUTPUT_FIELDS = ['lockingBytecode', 'value', 'tokenCategory', 'tokenAmount', 'nftCommitment'] as const;

export interface LoopContext {
  id: number;
  kind: 'counted' | 'dataDependent';
  line: number;
  file: string;
  // counted loops: `counter` runs from `from` while it is below `to`, in steps of 1
  counter?: string;
  from?: SymValue;
  to?: SymValue;
}

export type SymNode =
  | { t: 'int'; v: bigint }
  | { t: 'bytes'; v: string }
  | { t: 'bool'; v: boolean }
  | { t: 'str'; v: string }
  | { t: 'const'; name: string; val: SymValue }
  | { t: 'param'; name: string; kind: 'constructor' | 'argument'; type: string }
  // this.activeInputIndex: its own kind, so no user identifier can be mistaken for it
  | { t: 'activeIndex' }
  | { t: 'nullary'; op: string }
  | { t: 'intro'; io: IoKind; field: string; idx: SymValue }
  | { t: 'un'; op: string; e: SymValue }
  | { t: 'bin'; op: string; l: SymValue; r: SymValue }
  | { t: 'split'; e: SymValue; at: SymValue; part: number }
  | { t: 'slice'; e: SymValue; s: SymValue; end: SymValue }
  // `from` is the type of the operand, which decides what cashc emits (see castOperation)
  | { t: 'cast'; type: string; from: string; e: SymValue; unsafe: boolean }
  | { t: 'call'; fn: string; args: SymValue[] }
  | { t: 'new'; cls: string; args: SymValue[] }
  | { t: 'array'; els: SymValue[] }
  | { t: 'ite'; c: SymValue; a: SymValue; b: SymValue }
  // a variable inside a symbolically interpreted loop: the counter of a counted loop, or any other loop-carried
  // variable, whose value at a given iteration is unknown
  | { t: 'loopVariable'; name: string; loop: LoopContext; isCounter: boolean }
  // a loop-carried variable after the loop: unknown
  | { t: 'loopResult'; name: string; loop: LoopContext }
  // a value the interpreter could not follow; never equal to anything else
  | { t: 'opaque'; id: number; text: string; why: string }
  | { t: 'splitTuple'; e: SymValue; at: SymValue }
  | { t: 'valueTuple'; vals: SymValue[] };

// `alias`: the local the value was assigned to, for rendering; `aliasInHelper`: that local is a helper's
export type SymValue = SymNode & { alias?: string; aliasInHelper?: boolean };

export const COMPARISONS = new Set(['==', '!=', '<', '<=', '>', '>=']);
export const NEGATED: Record<string, string> = { '==': '!=', '!=': '==', '<': '>=', '<=': '>', '>': '<=', '>=': '<' };
export const FLIPPED: Record<string, string> = { '==': '==', '!=': '!=', '<': '>', '<=': '>=', '>': '<', '>=': '<=' };

// Expressions larger than this (after unrolling loops, say) are replaced by an opaque value
const MAX_SIZE = 600;

let opaqueIds = 0;

export const int = (v: bigint | number): SymValue => ({ t: 'int', v: BigInt(v) });
export const bytes = (hex: string): SymValue => ({ t: 'bytes', v: hex });
export const bool = (v: boolean): SymValue => ({ t: 'bool', v });
export const opaque = (text: string, why: string): SymValue => ({ t: 'opaque', id: ++opaqueIds, text, why });

export function children(v: SymValue): SymValue[] {
  switch (v.t) {
    case 'intro':
      return [v.idx];
    case 'un':
    case 'cast':
      return [v.e];
    case 'bin':
      return [v.l, v.r];
    case 'split':
    case 'splitTuple':
      return [v.e, v.at];
    case 'slice':
      return [v.e, v.s, v.end];
    case 'call':
    case 'new':
      return v.args;
    case 'array':
      return v.els;
    case 'ite':
      return [v.c, v.a, v.b];
    case 'valueTuple':
      return v.vals;
    default:
      return [];
  }
}

// Visits every distinct value object once: values share sub-values (a local used twice), so a tree walk could take
// exponential time on `x = x + x` repeated
export function walk(v: SymValue, visit: (x: SymValue) => boolean | void, seen = new Set<SymValue>()): void {
  if (seen.has(v)) return;
  seen.add(v);
  if (visit(v) === false) return;
  for (const child of children(v)) walk(child, visit, seen);
}

export function some(v: SymValue, predicate: (x: SymValue) => boolean): boolean {
  let found = false;
  walk(v, (x) => {
    if (found) return false;
    if (predicate(x)) found = true;
    return !found;
  });
  return found;
}

// Size for the blow-up cap: a named (aliased) sub-expression is rendered by its name, so it counts as 1
const sizes = new WeakMap<SymValue, number>();
function size(v: SymValue): number {
  const cached = sizes.get(v);
  if (cached !== undefined) return cached;
  const total = 1 + children(v).reduce((sum, child) => sum + (child.alias ? 1 : size(child)), 0);
  sizes.set(v, total);
  return total;
}

export function capSize(v: SymValue): SymValue {
  return size(v) > MAX_SIZE ? opaque('expression too large', 'size limit') : v;
}

const isLiteral = (v: SymValue): boolean => v.t === 'int' || v.t === 'bytes' || v.t === 'bool' || v.t === 'str';
export const isActiveIndex = (v: SymValue): boolean => v.t === 'activeIndex';

// Can evaluating this value make the script fail? (introspection of a missing index, split and slice bounds,
// casts, division, calls, anything not followed). Folding never drops such an operand.
function mayFail(v: SymValue): boolean {
  return some(
    v,
    (x) =>
      ['intro', 'split', 'slice', 'cast', 'call', 'new', 'opaque', 'loopVariable', 'loopResult'].includes(x.t) ||
      (x.t === 'bin' && (x.op === '/' || x.op === '%')),
  );
}

type Literal = Extract<SymValue, { t: 'int' | 'bytes' | 'bool' | 'str' }>;

// The literal an expression folds to, if it folds. Folding is only done where the VM would compute the same
// value; anything that would make the VM fail (split out of range, division by zero) does not fold.
const concreteValues = new WeakMap<SymValue, Literal | null>();
function concreteValue(v: SymValue): Literal | undefined {
  const cached = concreteValues.get(v);
  if (cached !== undefined) return cached ?? undefined;
  const result = foldValue(v);
  concreteValues.set(v, result ?? null);
  return result;
}

function foldValue(v: SymValue): Literal | undefined {
  switch (v.t) {
    case 'int':
    case 'bytes':
    case 'bool':
    case 'str':
      return v;
    case 'const':
      return concreteValue(v.val);
    case 'un':
      return foldUnary(v.op, concreteValue(v.e));
    case 'bin': {
      const l = concreteValue(v.l);
      const r = concreteValue(v.r);
      return l && r ? foldBinary(v.op, l, r) : undefined;
    }
    case 'split':
      return foldSplit(concreteValue(v.e), concreteValue(v.at), v.part);
    case 'slice':
      return foldSlice(concreteValue(v.e), concreteValue(v.s), concreteValue(v.end));
    case 'ite': {
      const c = concreteValue(v.c);
      return c?.t === 'bool' ? concreteValue(c.v ? v.a : v.b) : undefined;
    }
    default:
      return undefined;
  }
}

export function concreteInt(v: SymValue): bigint | undefined {
  const c = concreteValue(v);
  return c?.t === 'int' ? c.v : undefined;
}

export function concreteBytes(v: SymValue): string | undefined {
  const c = concreteValue(v);
  return c?.t === 'bytes' ? c.v : undefined;
}

export function concreteBool(v: SymValue): boolean | undefined {
  const c = concreteValue(v);
  return c?.t === 'bool' ? c.v : undefined;
}

function foldUnary(op: string, e: Literal | undefined): Literal | undefined {
  if (!e) return undefined;
  if (op === '-' && e.t === 'int') return { t: 'int', v: -e.v };
  if (op === '!' && e.t === 'bool') return { t: 'bool', v: !e.v };
  if (op === '.length' && e.t === 'bytes') return { t: 'int', v: BigInt(e.v.length / 2) };
  return undefined;
}

function foldSplit(e: Literal | undefined, at: Literal | undefined, part: number): Literal | undefined {
  if (e?.t !== 'bytes' || at?.t !== 'int' || at.v < 0n || at.v > BigInt(e.v.length / 2)) return undefined;
  const n = Number(at.v) * 2;
  return { t: 'bytes', v: part === 0 ? e.v.slice(0, n) : e.v.slice(n) };
}

function foldSlice(e: Literal | undefined, s: Literal | undefined, end: Literal | undefined): Literal | undefined {
  if (e?.t !== 'bytes' || s?.t !== 'int' || end?.t !== 'int') return undefined;
  if (s.v < 0n || s.v > end.v || end.v > BigInt(e.v.length / 2)) return undefined;
  return { t: 'bytes', v: e.v.slice(Number(s.v) * 2, Number(end.v) * 2) };
}

function foldBinary(op: string, l: Literal, r: Literal): Literal | undefined {
  if (l.t === 'int' && r.t === 'int') return foldIntegers(op, l.v, r.v);
  if (l.t === 'bytes' && r.t === 'bytes') {
    if (op === '+') return { t: 'bytes', v: l.v + r.v };
    if (op === '==' || op === '!=') return { t: 'bool', v: (l.v === r.v) === (op === '==') };
  }
  if (l.t === 'bool' && r.t === 'bool') {
    if (op === '&&') return { t: 'bool', v: l.v && r.v };
    if (op === '||') return { t: 'bool', v: l.v || r.v };
    if (op === '==' || op === '!=') return { t: 'bool', v: (l.v === r.v) === (op === '==') };
  }
  return undefined;
}

function foldIntegers(op: string, a: bigint, b: bigint): Literal | undefined {
  switch (op) {
    case '+':
      return { t: 'int', v: a + b };
    case '-':
      return { t: 'int', v: a - b };
    case '*':
      return { t: 'int', v: a * b };
    // BigInt division and modulo truncate towards zero, as OP_DIV and OP_MOD do; division by zero fails in the VM
    case '/':
      return b === 0n ? undefined : { t: 'int', v: a / b };
    case '%':
      return b === 0n ? undefined : { t: 'int', v: a % b };
    case '<':
      return { t: 'bool', v: a < b };
    case '<=':
      return { t: 'bool', v: a <= b };
    case '>':
      return { t: 'bool', v: a > b };
    case '>=':
      return { t: 'bool', v: a >= b };
    case '==':
      return { t: 'bool', v: a === b };
    case '!=':
      return { t: 'bool', v: a !== b };
    default:
      return undefined;
  }
}

// Constructors with light simplification: constant folding, and && / || with a constant operand when the operand
// that would disappear cannot fail. Concatenations of named constants stay unfolded so the rendering keeps the names.
export function binary(op: string, l: SymValue, r: SymValue): SymValue {
  const lc = concreteValue(l);
  const rc = concreteValue(r);
  if (op === '&&' || op === '||') {
    const simplified = simplifyLogical(op, l, r, lc, rc);
    if (simplified) return simplified;
  }
  const keepsNames = lc?.t === 'bytes' && op === '+' && !(isLiteral(l) && isLiteral(r));
  if (lc && rc && !keepsNames) {
    const folded = foldBinary(op, lc, rc);
    if (folded) return folded;
  }
  return capSize({ t: 'bin', op, l, r });
}

// `true && x` is x and `false || x` is x; `false && x` and `true || x` are constants, but OP_BOOLAND and OP_BOOLOR
// evaluate both operands, so they only fold when x cannot fail
function simplifyLogical(op: string, l: SymValue, r: SymValue, lc?: Literal, rc?: Literal): SymValue | undefined {
  const absorbing = op === '||';
  if (lc?.t === 'bool') return lc.v !== absorbing ? r : mayFail(r) ? undefined : bool(absorbing);
  if (rc?.t === 'bool') return rc.v !== absorbing ? l : mayFail(l) ? undefined : bool(absorbing);
  return undefined;
}

export function unary(op: string, e: SymValue): SymValue {
  const folded = op === '!' || (op === '-' && isLiteral(e)) ? foldUnary(op, concreteValue(e)) : undefined;
  return folded ?? capSize({ t: 'un', op, e });
}

export function ifThenElse(c: SymValue, a: SymValue, b: SymValue): SymValue {
  const cv = concreteBool(c);
  if (cv !== undefined) return cv ? a : b;
  if (key(a) === key(b)) return a;
  return capSize({ t: 'ite', c, a, b });
}

export function negate(c: SymValue): SymValue {
  if (c.t === 'bin' && COMPARISONS.has(c.op)) return binary(NEGATED[c.op], c.l, c.r);
  if (c.t === 'un' && c.op === '!') return c.e;
  return unary('!', c);
}

// A local keeps its name for rendering, unless the value is trivial to read anyway
const TRIVIAL = new Set(['int', 'bytes', 'bool', 'str', 'const', 'param', 'activeIndex', 'nullary', 'intro']);
export function withAlias(v: SymValue, name: string, inHelper = false): SymValue {
  if (TRIVIAL.has(v.t) || ['loopVariable', 'loopResult', 'opaque', 'splitTuple', 'valueTuple'].includes(v.t)) return v;
  if (v.alias === name && Boolean(v.aliasInHelper) === inHelper) return v;
  // `i = i - 1` inside a loop: keep the expression, a self-referential name would not read
  if (some(v, (x) => (x.t === 'loopVariable' || x.t === 'loopResult') && x.name === name)) return v;
  return { ...v, alias: name, aliasInHelper: inHelper || undefined };
}

// ------------------------------------------------------------------ canonical keys

// The full structure of a value, aliases ignored: two values with the same key are the same expression. Keys are
// interned: a value's key is a short id for its structure, built from the ids of its children, so a key stays
// small however much the value shares (and however long its literals are)
const keys = new WeakMap<SymValue, string>();
let structures = new Map<string, string>();
let generation = 0;
export function key(v: SymValue): string {
  const cached = keys.get(v);
  if (cached !== undefined) return cached;
  const structure = canonical(v);
  let k = structures.get(structure);
  if (k === undefined) {
    k = `#${generation}.${structures.size}`;
    structures.set(structure, k);
  }
  keys.set(v, k);
  return k;
}

// Forget the structures of earlier summaries (their values are never compared with new ones)
export function startKeyGeneration(): void {
  structures = new Map();
  generation++;
}

function canonical(v: SymValue): string {
  const list = (xs: SymValue[]): string => xs.map(key).join(',');
  switch (v.t) {
    case 'int':
      return `int:${v.v}`;
    case 'bytes':
      return `bytes:${v.v}`;
    case 'bool':
      return `bool:${v.v}`;
    case 'str':
      return `str:${JSON.stringify(v.v)}`;
    case 'const':
      return `const:${v.name}`;
    case 'param':
      return `param:${v.kind}:${v.name}`;
    case 'activeIndex':
      return 'activeIndex';
    case 'nullary':
      return `nullary:${v.op}`;
    case 'intro':
      return `intro:${v.io}:${v.field}(${key(v.idx)})`;
    case 'un':
      return `un:${v.op}(${key(v.e)})`;
    case 'bin':
      return `bin:${v.op}(${key(v.l)},${key(v.r)})`;
    case 'split':
      return `split:${v.part}(${key(v.e)},${key(v.at)})`;
    case 'slice':
      return `slice(${key(v.e)},${key(v.s)},${key(v.end)})`;
    case 'cast':
      return `cast:${v.unsafe}:${v.from}>${v.type}(${key(v.e)})`;
    case 'call':
      return `call:${v.fn}(${list(v.args)})`;
    case 'new':
      return `new:${v.cls}(${list(v.args)})`;
    case 'array':
      return `array(${list(v.els)})`;
    case 'ite':
      return `ite(${key(v.c)},${key(v.a)},${key(v.b)})`;
    case 'loopVariable':
      return `loopVariable:${v.loop.id}:${v.name}`;
    case 'loopResult':
      return `loopResult:${v.loop.id}:${v.name}`;
    case 'opaque':
      return `opaque:${v.id}`;
    case 'splitTuple':
      return `splitTuple(${key(v.e)},${key(v.at)})`;
    case 'valueTuple':
      return `valueTuple(${list(v.vals)})`;
  }
}

// ------------------------------------------------------------------ indices

// An index as a known base plus a constant offset. The active input index is a base of its own; when it is pinned
// (or declared) to a number, it folds into the offset.
export type LinearIndex =
  | { kind: 'constant'; offset: bigint }
  | { kind: 'active'; offset: bigint }
  | { kind: 'symbolic'; base: SymValue; offset: bigint };

export function linearIndex(v: SymValue, pin: number | null): LinearIndex {
  const c = concreteInt(v);
  if (c !== undefined) return { kind: 'constant', offset: c };
  if (v.t === 'activeIndex')
    return pin !== null ? { kind: 'constant', offset: BigInt(pin) } : { kind: 'active', offset: 0n };
  if (v.t === 'bin' && (v.op === '+' || v.op === '-')) {
    const l = linearIndex(v.l, pin);
    const r = linearIndex(v.r, pin);
    if (r.kind === 'constant') return { ...l, offset: v.op === '+' ? l.offset + r.offset : l.offset - r.offset };
    if (l.kind === 'constant' && v.op === '+') return { ...r, offset: l.offset + r.offset };
  }
  return { kind: 'symbolic', base: v, offset: 0n };
}

// ------------------------------------------------------------------ rendering (for people only)

export const ACTIVE_INPUT_INDEX = 'this.activeInputIndex';

export interface RenderContext {
  pin: number | null;
  // when set, aliased sub-expressions are rendered by name and recorded for a legend
  aliases?: AliasTable;
}

function indexLabel(v: SymValue, rc: RenderContext): string {
  const lin = linearIndex(v, rc.pin);
  const offset = (n: bigint): string => (n === 0n ? '' : n > 0n ? `+${n}` : `${n}`);
  if (lin.kind === 'constant') return String(lin.offset);
  if (lin.kind === 'active') return `${ACTIVE_INPUT_INDEX}${offset(lin.offset)}`;
  return `${render(lin.base, rc)}${offset(lin.offset)}`;
}

export function render(v: SymValue, rc: RenderContext, top = false): string {
  if (rc.aliases && v.alias && !top) return rc.aliases.use(v);
  const sub = (x: SymValue): string => {
    const text = render(x, rc);
    const bare = rc.aliases && x.alias;
    return !bare && (x.t === 'bin' || x.t === 'ite') ? `(${text})` : text;
  };
  const list = (xs: SymValue[]): string => xs.map((x) => render(x, rc)).join(', ');
  switch (v.t) {
    case 'int':
      return v.v.toString();
    case 'bytes':
      return `0x${v.v}`;
    case 'bool':
      return String(v.v);
    case 'str':
      return JSON.stringify(v.v);
    case 'const':
    case 'param':
    case 'loopVariable':
      return v.name;
    case 'activeIndex':
      return rc.pin !== null ? String(rc.pin) : ACTIVE_INPUT_INDEX;
    case 'nullary':
      return v.op;
    case 'intro':
      return `${v.io}[${indexLabel(v.idx, rc)}].${v.field}`;
    case 'un':
      return v.op === '.length' || v.op === '.reverse()' ? `${sub(v.e)}${v.op}` : `${v.op}${sub(v.e)}`;
    case 'bin':
      return `${sub(v.l)} ${v.op} ${sub(v.r)}`;
    case 'split':
      return `${sub(v.e)}.split(${render(v.at, rc)})[${v.part}]`;
    case 'slice':
      return `${sub(v.e)}.slice(${render(v.s, rc)}, ${render(v.end, rc)})`;
    case 'cast':
      return `${v.unsafe ? 'unsafe_' : ''}${v.type}(${render(v.e, rc)})`;
    case 'call':
      return `${v.fn}(${list(v.args)})`;
    case 'new':
      return `${v.cls}(${list(v.args)})`;
    case 'array':
      return `[${list(v.els)}]`;
    case 'ite':
      return `${sub(v.c)} ? ${sub(v.a)} : ${sub(v.b)}`;
    case 'loopResult':
      return `${v.name}<after the loop at line ${v.loop.line}>`;
    case 'opaque':
      return `<${v.text}>`;
    default:
      return '<tuple>';
  }
}

// Names shown for aliased sub-expressions. A name that is already taken by a parameter, a constant, a loop
// variable or another value with the same local name gets a suffix: `amount#2`.
export class AliasTable {
  readonly order: string[] = [];
  private byName = new Map<string, SymValue>();
  private byKey = new Map<string, string>();
  private suffixes = new Map<string, number>();

  constructor(private reserved: Set<string> = new Set()) {}

  use(v: SymValue): string {
    const k = key(v);
    const known = this.byKey.get(k);
    if (known) return known;
    const base = v.alias ?? 'value';
    let name = base;
    // the next suffix to try per base name, so that naming stays linear however many values share a name
    for (let n = this.suffixes.get(base) ?? 2; this.byName.has(name) || this.reserved.has(name); n++) {
      name = `${base}#${n}`;
      this.suffixes.set(base, n + 1);
    }
    this.byName.set(name, v);
    this.byKey.set(k, name);
    this.order.push(name);
    return name;
  }

  // a fresh name for an unnamed value (an index built from nested conditions, say)
  name(v: SymValue, base: string): string {
    return this.use(v.alias ? v : { ...v, alias: base });
  }

  definition(name: string): SymValue | undefined {
    return this.byName.get(name);
  }
}
