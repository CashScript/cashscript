// An evaluator for the summary's structured terms over a concrete transaction, and a checker that evaluates every
// claim of a FunctionSummary on a transaction the VM accepted. A claim whose conditions hold must be true; a claim
// whose conditions do not hold is vacuous; a term that cannot be evaluated here (a signature, a hash this harness
// does not model, a value the analysis did not follow) is counted as not evaluated, never as true.
import {
  secp256k1,
  bigIntToVmNumber,
  binToHex,
  encodeDataPush,
  hash160,
  hash256,
  hexToBin,
  ripemd160,
  sha1,
  sha256,
  utf8ToBin,
  vmNumberToBigInt,
} from '@bitauth/libauth';
import type {
  Check,
  SequenceLock,
  SignatureCheck,
  CastOperation,
  ConstrainedEntry,
  FunctionSummary,
  PositionSummary,
  ProjectionStep,
  Term,
} from '../src/index.js';

export class CannotEvaluate extends Error {}

type Value = bigint | string | boolean;

export interface Fields {
  value: bigint;
  lockingBytecode: string;
  tokenCategory: string;
  tokenAmount: bigint;
  nftCommitment: string;
  // inputs only, as the VM's introspection opcodes push them
  outpointTransactionHash?: string;
  outpointIndex?: bigint;
  sequenceNumber?: bigint;
  unlockingBytecode?: string;
}

export interface TxEnv {
  inputs: Fields[];
  outputs: Fields[];
  active: number;
  locktime: bigint;
  version: bigint;
  params: Record<string, Value>;
  // the public key of the signer of each signature argument
  signers: Record<string, string>;
}

interface Scope extends TxEnv {
  definitions: Record<string, Term>;
  counters: Map<number, bigint>;
  // list the claims without evaluating them
  dry?: boolean;
}

// ------------------------------------------------------------------ values

const toNumberBytes = (n: bigint): string => binToHex(bigIntToVmNumber(n));

function fromNumberBytes(hex: string): bigint {
  const n = vmNumberToBigInt(hexToBin(hex), { requireMinimalEncoding: false, maximumVmNumberByteLength: 10_000 });
  if (typeof n === 'string') throw new CannotEvaluate(`not a number: ${hex}`);
  return n;
}

const asBytes = (v: Value): string =>
  typeof v === 'bigint' ? toNumberBytes(v) : typeof v === 'boolean' ? (v ? '01' : '') : v;
const asInt = (v: Value): bigint =>
  typeof v === 'bigint' ? v : typeof v === 'boolean' ? (v ? 1n : 0n) : fromNumberBytes(v);
const asBool = (v: Value): boolean => (typeof v === 'boolean' ? v : asInt(v) !== 0n);

function equal(a: Value, b: Value): boolean {
  if (typeof a === typeof b) return a === b;
  // the VM compares a boolean with a number as numbers (OP_NUMEQUAL)
  if (typeof a === 'boolean' || typeof b === 'boolean') return asInt(a) === asInt(b);
  return asBytes(a) === asBytes(b);
}

function compare(op: string, a: Value, b: Value): boolean {
  if (op === '==') return equal(a, b);
  if (op === '!=') return !equal(a, b);
  const [x, y] = [asInt(a), asInt(b)];
  if (op === '<') return x < y;
  if (op === '<=') return x <= y;
  if (op === '>') return x > y;
  if (op === '>=') return x >= y;
  throw new CannotEvaluate(`operator ${op}`);
}

// ------------------------------------------------------------------ terms

export function evaluateTerm(term: Term, scope: Scope): Value {
  const ev = (t: Term): Value => evaluateTerm(t, scope);
  switch (term.t) {
    case 'int':
      return BigInt(term.value);
    case 'bytes':
      return term.hex;
    case 'bool':
      return term.value;
    case 'string':
      return binToHex(utf8ToBin(term.value));
    case 'constant':
      return ev(term.value);
    case 'parameter':
      if (!(term.name in scope.params)) throw new CannotEvaluate(`parameter ${term.name}`);
      return scope.params[term.name];
    case 'activeInputIndex':
      return BigInt(scope.active);
    case 'global':
      return globalValue(term.name, scope);
    case 'field':
      return fieldValue(term.io, Number(asInt(ev(term.index))), term.field, scope);
    case 'unary':
      return unary(term.op, ev(term.operand));
    case 'binary':
      return binary(term.op, ev(term.left), ev(term.right));
    case 'split':
      return splitAt(asBytes(ev(term.value)), Number(asInt(ev(term.at))), term.part);
    case 'slice':
      return sliceBytes(asBytes(ev(term.value)), Number(asInt(ev(term.start))), Number(asInt(ev(term.end))));
    case 'cast':
      return applyCast(term.cast, ev(term.value));
    case 'call':
      return call(term.name, term.args.map(ev));
    case 'new':
      return instantiate(term.name, term.args, scope);
    case 'if':
      return asBool(ev(term.condition)) ? ev(term.then) : ev(term.else);
    case 'loopCounter': {
      // a claim may only mention the counter of the loop row it belongs to
      const value = scope.counters.get(term.loopId);
      if (value === undefined) throw new Malformed(`the loop counter ${term.name} is out of scope`);
      return value;
    }
    case 'ref':
      if (!scope.definitions[term.name]) throw new CannotEvaluate(`definition ${term.name}`);
      return ev(scope.definitions[term.name]);
    case 'unknown':
      // an analysed claim never contains a value the analysis did not follow
      throw new Malformed(`a claim contains a value the analysis did not follow: ${term.text}`);
    default:
      throw new CannotEvaluate(`term ${term.t}`);
  }
}

// A claim the summary should not make at all: it mentions a variable out of scope or an unknown value
export class Malformed extends CannotEvaluate {}

function globalValue(name: string, scope: Scope): Value {
  if (name === 'tx.inputs.length') return BigInt(scope.inputs.length);
  if (name === 'tx.outputs.length') return BigInt(scope.outputs.length);
  if (name === 'tx.locktime' || name === 'tx.time') return scope.locktime;
  if (name === 'tx.version') return scope.version;
  throw new CannotEvaluate(name);
}

function fieldValue(io: 'in' | 'out', index: number, field: string, scope: TxEnv): Value {
  const entry = (io === 'in' ? scope.inputs : scope.outputs)[index];
  if (!entry) throw new MissingIndex(`${io}[${index}] does not exist`);
  const value = entry[field as keyof Fields];
  if (value === undefined) throw new CannotEvaluate(`field ${field}`);
  return value;
}

// The subject of a claim does not exist in the transaction: if the check ran, the VM would have failed
export class MissingIndex extends CannotEvaluate {}

function unary(op: string, v: Value): Value {
  if (op === '!') return !asBool(v);
  if (op === '-') return -asInt(v);
  if (op === '.length') return BigInt(asBytes(v).length / 2);
  if (op === '.reverse()') return (asBytes(v).match(/../g) ?? []).reverse().join('');
  throw new CannotEvaluate(`unary ${op}`);
}

function binary(op: string, l: Value, r: Value): Value {
  switch (op) {
    // concatenation when either side is bytes; otherwise numbers (a bool read as an int is 0 or 1)
    case '+':
      return typeof l === 'string' || typeof r === 'string' ? asBytes(l) + asBytes(r) : asInt(l) + asInt(r);
    case '-':
      return asInt(l) - asInt(r);
    case '*':
      return asInt(l) * asInt(r);
    case '/':
    case '%': {
      const d = asInt(r);
      if (d === 0n) throw new CannotEvaluate('division by zero');
      return op === '/' ? asInt(l) / d : asInt(l) % d;
    }
    case '&&':
      return asBool(l) && asBool(r);
    case '||':
      return asBool(l) || asBool(r);
    default:
      return compare(op, l, r);
  }
}

// An out-of-range split or slice fails the script: a claim that reads one cannot hold on an accepted transaction
export class OutOfRange extends CannotEvaluate {}

function splitAt(hex: string, at: number, part: number): string {
  if (at < 0 || at * 2 > hex.length) throw new OutOfRange(`split(${at}) of ${hex.length / 2} bytes`);
  return part === 0 ? hex.slice(0, at * 2) : hex.slice(at * 2);
}

function sliceBytes(hex: string, start: number, end: number): string {
  if (start < 0 || end < start || end * 2 > hex.length) throw new OutOfRange(`slice(${start}, ${end})`);
  return hex.slice(start * 2, end * 2);
}

// What the script computes for a cast (see castOperation in src/summary/classify.ts)
export function applyCast(cast: CastOperation, v: Value): Value {
  if (cast.opcode === 'OP_BIN2NUM') return fromNumberBytes(asBytes(v));
  if (cast.opcode === 'OP_0NOTEQUAL') return asInt(v) !== 0n;
  if (cast.opcode === 'OP_NUM2BIN') return numberToBytes(asInt(v), Number(/\d+$/.exec(cast.type)![0]));
  // no opcode: the same stack bytes, read as the new type by whatever operation comes next
  if (cast.type === 'int') return asInt(v);
  if (cast.type === 'bool') return v;
  return asBytes(v);
}

// OP_NUM2BIN: the minimal encoding, zero-padded to `size` bytes, with the sign bit moved to the last byte
function numberToBytes(n: bigint, size: number): string {
  const bytes = hexToBin(toNumberBytes(n));
  if (bytes.length > size) throw new OutOfRange(`${n} does not fit in ${size} bytes`);
  const out = new Uint8Array(size);
  out.set(bytes);
  if (bytes.length > 0) {
    const sign = bytes[bytes.length - 1] & 0x80;
    out[bytes.length - 1] &= 0x7f;
    out[size - 1] |= sign;
  }
  return binToHex(out);
}

function call(name: string, args: Value[]): Value {
  const bin = (v: Value): Uint8Array => hexToBin(asBytes(v));
  switch (name) {
    case 'hash160':
      return binToHex(hash160(bin(args[0])));
    case 'hash256':
      return binToHex(hash256(bin(args[0])));
    case 'sha256':
      return binToHex(sha256.hash(bin(args[0])));
    case 'ripemd160':
      return binToHex(ripemd160.hash(bin(args[0])));
    case 'sha1':
      return binToHex(sha1.hash(bin(args[0])));
    case 'abs':
      return asInt(args[0]) < 0n ? -asInt(args[0]) : asInt(args[0]);
    case 'min':
      return asInt(args[0]) < asInt(args[1]) ? asInt(args[0]) : asInt(args[1]);
    case 'max':
      return asInt(args[0]) > asInt(args[1]) ? asInt(args[0]) : asInt(args[1]);
    case 'within':
      return asInt(args[0]) >= asInt(args[1]) && asInt(args[0]) < asInt(args[2]);
    case 'toPaddedBytes':
      return numberToBytes(asInt(args[0]), Number(asInt(args[1])));
    default:
      throw new CannotEvaluate(`call ${name}`);
  }
}

function instantiate(name: string, args: Term[], scope: Scope): Value {
  const hex = (t: Term): string => asBytes(evaluateTerm(t, scope));
  if (name === 'LockingBytecodeP2PKH') return `76a914${hex(args[0])}88ac`;
  if (name === 'LockingBytecodeP2SH20') return `a914${hex(args[0])}87`;
  if (name === 'LockingBytecodeP2SH32') return `aa20${hex(args[0])}87`;
  if (name === 'LockingBytecodeNullData' && args[0]?.t === 'array') {
    return `6a${args[0].elements.map((e) => binToHex(encodeDataPush(hexToBin(hex(e))))).join('')}`;
  }
  throw new CannotEvaluate(`new ${name}`);
}

// ------------------------------------------------------------------ claims

export type Verdict = 'holds' | 'vacuous' | 'violated' | 'notEvaluated';

export interface ClaimResult {
  claim: string;
  // the claim as stated in the summary: the same for every instance of a loop row
  id: string;
  // the claim without its conditions, and its conditions (as JSON terms)
  statement: string;
  conditions: string[];
  kind: string;
  conditional: boolean;
  verdict: Verdict;
  why?: string;
}

// Every claim of the summary (its id, kind and whether it is conditional), without a transaction
export function listClaims(f: FunctionSummary): ClaimResult[] {
  const env: TxEnv = { inputs: [], outputs: [], active: 0, locktime: 0n, version: 2n, params: {}, signers: {} };
  return checkClaims(f, env, true);
}

// Every claim of the summary, evaluated on a transaction the VM accepted
export function checkClaims(f: FunctionSummary, env: TxEnv, dry = false): ClaimResult[] {
  const base: Scope = { ...env, definitions: f.definitionTerms, counters: new Map(), dry };
  const results: ClaimResult[] = [];
  for (const [io, positions] of [
    ['out', f.outputs],
    ['in', f.inputs],
  ] as const) {
    for (const p of positions) results.push(...positionClaims(io, p, base));
  }
  results.push(...countClaims(f, base));
  for (const [kind, checks] of [
    ['relation', f.relations],
    ['other check', f.otherChecks],
  ] as const) {
    for (const c of checks) {
      results.push(
        judge(`${kind} ${c.expression}`, kind, c.conditionTerms, base, () => asBool(evaluateTerm(c.expressionTerm, base))),
      );
    }
  }
  for (const c of f.timeChecks) results.push(...timeCheckClaims(c, base));
  for (const s of f.signatures) {
    results.push(judge(`${s.kind} with ${s.key}`, 'signature', s.conditionTerms, base, () => signatureHolds(s, base)));
  }
  return results;
}

// `tx.time >= n` (OP_CHECKLOCKTIMEVERIFY) holds of the locktime; `this.age >= n` is checked as the VM enforces it
function timeCheckClaims(c: Check, base: Scope): ClaimResult[] {
  const claim = `time check ${c.expression}`;
  const lock = c.sequenceLock;
  if (!lock) return [judge(claim, 'time check', c.conditionTerms, base, () => asBool(evaluateTerm(c.expressionTerm, base)))];
  if (lock.kind === 'disabled' || lock.kind === 'notCovered') return [];
  return [judge(claim, 'sequence lock', c.conditionTerms, base, () => sequenceLockHolds(lock, base))];
}

function sequenceLockHolds(lock: SequenceLock, scope: Scope): boolean {
  if (lock.kind !== 'relative') return false;
  const sequence = scope.inputs[scope.active].sequenceNumber;
  if (sequence === undefined) throw new CannotEvaluate('sequence number');
  const disabled = (sequence & (1n << 31n)) !== 0n;
  const time = (sequence & (1n << 22n)) !== 0n;
  return scope.version >= 2n && !disabled && time === (lock.type === 'time') && (sequence & 0xffffn) >= BigInt(lock.minimum);
}

// A signature check holds when the key is the signer's: for checkSig and checkMultiSig, the keys of the templates
// that produced the signatures (in order, for checkMultiSig); for checkDataSig, the signature verifies over the
// message with the key
function signatureHolds(s: SignatureCheck, scope: Scope): boolean {
  if (s.kind === 'checkDataSig') {
    const signature = hexToBin(asBytes(evaluateTerm(s.signatureTerm, scope)));
    const message = sha256.hash(hexToBin(asBytes(evaluateTerm(s.messageTerm!, scope))));
    const key = hexToBin(asBytes(evaluateTerm(s.keyTerm, scope)));
    return signature.length === 64
      ? secp256k1.verifySignatureSchnorr(signature, key, message)
      : secp256k1.verifySignatureDERLowS(signature, key, message);
  }
  const signers = signerKeys(s.signatureTerm, scope);
  const keys =
    s.keyTerm.t === 'array'
      ? s.keyTerm.elements.map((k) => asBytes(evaluateTerm(k, scope)))
      : [asBytes(evaluateTerm(s.keyTerm, scope))];
  if (s.kind === 'checkSig') return signers[0] === keys[0];
  let k = 0;
  return signers.every((signer) => {
    while (k < keys.length && keys[k] !== signer) k++;
    return k++ < keys.length;
  });
}

function signerKeys(term: Term, scope: Scope): string[] {
  const terms = term.t === 'array' ? term.elements : [term];
  return terms.map((t) => {
    if (t.t !== 'parameter' || !(t.name in scope.signers)) throw new CannotEvaluate('signature not from a signer');
    return scope.signers[t.name];
  });
}

function positionClaims(io: 'in' | 'out', p: PositionSummary, base: Scope): ClaimResult[] {
  const results: ClaimResult[] = [];
  let instances: Array<[number, Scope]>;
  try {
    instances = instancesOf(p, base);
  } catch (error) {
    if (!(error instanceof CannotEvaluate)) throw error;
    const claim = `${io}[${p.label}] index`;
    return [
      {
        claim,
        id: claim,
        statement: claim,
        conditions: [],
        kind: 'index',
        conditional: false,
        verdict: 'notEvaluated',
        why: error.message,
      },
    ];
  }
  for (const [n, scope] of instances) {
    for (const field of p.fields) {
      for (const e of field.entries) {
        if (e.status !== 'constrained') continue;
        const at = `${io}[${p.label}${p.index.kind === 'loop' ? `=${n}` : ''}].${field.field}`;
        const claim = `${at} ${e.projection ?? ''} ${e.operator} ${'value' in e ? e.value : e.values.join(' | ')}`;
        results.push(judge(claim, entryKind(p, e), e.conditionTerms, scope, () => entryHolds(io, n, field.field, e, scope)));
      }
    }
  }
  return results;
}

// The kind of an entry, for coverage: strength, and whether it is conditional, in a loop row, or about a projection
export function entryKind(p: PositionSummary, e: ConstrainedEntry): string {
  const shape =
    p.index.kind === 'loop' ? 'loop row' : e.condition ? (e.loops ? 'in a loop' : 'conditional') : 'unconditional';
  const casts = e.projectionSteps?.some((s) => s.kind === 'cast') ? '+cast' : '';
  return `${e.strength}${e.projectionSteps ? `+projection${casts}` : ''}/${shape}`;
}

const MAX_LOOP_INSTANCES = 64;

function instancesOf(p: PositionSummary, base: Scope): Array<[number, Scope]> {
  const index = p.index;
  if (base.dry) return [[0, base]];
  if (index.kind === 'fixed') return [[index.index, base]];
  if (index.kind === 'activeRelative') return [[base.active + index.offset, base]];
  if (index.kind === 'expression') return [[Number(asInt(evaluateTerm(index.term, base))), base]];
  const from = asInt(evaluateTerm(index.fromTerm, base));
  const to = asInt(evaluateTerm(index.toTerm, base));
  if (to - from > BigInt(MAX_LOOP_INSTANCES)) throw new CannotEvaluate('loop range too large for the harness');
  const out: Array<[number, Scope]> = [];
  for (let i = from; i < to; i++) {
    const counters = new Map(base.counters).set(index.loopId, i);
    out.push([Number(i) + index.offset, { ...base, counters }]);
  }
  return out;
}

function entryHolds(io: 'in' | 'out', n: number, field: string, e: ConstrainedEntry, scope: Scope): boolean {
  if (e.operator === 'relation') return asBool(evaluateTerm((e as { valueTerm: Term }).valueTerm, scope));
  const subject = applyProjection(fieldValue(io, n, field, scope), e.projectionSteps ?? []);
  if ('valueTerms' in e) return e.valueTerms.some((t) => equal(subject, evaluateTerm(t, scope)));
  if (e.strength === 'copiedFromInput') checkCopied(field, e, scope);
  return compare(e.operator, subject, evaluateTerm(e.valueTerm, scope));
}

// `copiedFromInput` states that the value is the same field of input `copiedFrom`, bare on both sides
function checkCopied(field: string, e: ConstrainedEntry & { valueTerm: Term }, scope: Scope): void {
  const t = e.valueTerm;
  if (e.projection || t.t !== 'field' || t.io !== 'in' || t.field !== field) {
    throw new Malformed(`copiedFromInput, but the value is not the bare field ${field} of an input`);
  }
  const index = Number(asInt(evaluateTerm(t.index, scope)));
  if (e.copiedFrom !== undefined && /^\d+$/.test(e.copiedFrom) && Number(e.copiedFrom) !== index) {
    throw new Malformed(`copiedFrom ${e.copiedFrom}, but the value is input ${index}`);
  }
}

export function applyProjection(v: Value, steps: ProjectionStep[]): Value {
  let current = v;
  for (const step of steps) {
    if (step.kind === 'range') {
      const hex = asBytes(current);
      const end = step.to === null ? hex.length / 2 : step.to;
      current = sliceBytes(hex, step.from, end);
    } else if (step.kind === 'length') current = BigInt(asBytes(current).length / 2);
    else if (step.kind === 'cast') current = applyCast(step.cast, current);
    else throw new CannotEvaluate('symbolic range');
  }
  return current;
}

function countClaims(f: FunctionSummary, base: Scope): ClaimResult[] {
  const results: ClaimResult[] = [];
  const plain = (claim: string, kind: string, holds: boolean): ClaimResult => ({
    claim,
    id: claim,
    statement: claim,
    conditions: [],
    kind,
    conditional: false,
    verdict: base.dry ? 'notEvaluated' : holds ? 'holds' : 'violated',
  });
  for (const [which, c, n] of [
    ['outputs', f.outputCount, base.outputs.length],
    ['inputs', f.inputCount, base.inputs.length],
  ] as const) {
    if (c.exact !== null) results.push(plain(`${which} count == ${c.exact}`, 'count', n === c.exact));
    if (c.min !== null) results.push(plain(`${which} count >= ${c.min}`, 'count', n >= c.min));
    if (c.max !== null) results.push(plain(`${which} count <= ${c.max}`, 'count', n <= c.max));
    for (const b of c.otherBounds) {
      results.push(
        judge(b.expression, 'other count check', b.conditionTerms, base, () => asBool(evaluateTerm(b.expressionTerm, base))),
      );
    }
  }
  const a = f.activeInputIndex;
  if (a.kind === 'fixed') results.push(plain(`active input == ${a.index}`, 'active input', base.active === a.index));
  if (a.kind === 'oneOf')
    results.push(plain(`active input in ${a.indices}`, 'active input', a.indices.includes(base.active)));
  return results;
}

function judge(
  claim: string,
  kind: string,
  conditions: Term[] | undefined,
  scope: Scope,
  holds: () => boolean,
): ClaimResult {
  const result = (verdict: Verdict, why?: string): ClaimResult => ({
    claim,
    id: `${claim.replace(/=-?\d+\]/, ']')} ${JSON.stringify(conditions ?? [])}`,
    statement: claim.replace(/=-?\d+\]/, ']'),
    conditions: (conditions ?? []).map((c) => JSON.stringify(c)),
    kind,
    conditional: Boolean(conditions?.length),
    verdict,
    why,
  });
  if (scope.dry) return result('notEvaluated');
  try {
    if (!(conditions ?? []).every((c) => asBool(evaluateTerm(c, scope)))) return result('vacuous');
  } catch (error) {
    if (!(error instanceof CannotEvaluate)) throw error;
    return result(error instanceof Malformed ? 'violated' : 'notEvaluated', `condition: ${error.message}`);
  }
  try {
    return result(holds() ? 'holds' : 'violated');
  } catch (error) {
    if (!(error instanceof CannotEvaluate)) throw error;
    // the check's conditions hold, so it ran: a missing subject or an out-of-range projection would have failed it
    const failedInVm = error instanceof MissingIndex || error instanceof OutOfRange || error instanceof Malformed;
    return result(failedInVm ? 'violated' : 'notEvaluated', error.message);
  }
}
