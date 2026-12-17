// Unit tests of the claim evaluator used by the VM-differential test: it must judge true claims as holding and
// false ones as violated, and it must never let a claim pass that it cannot evaluate.
import { CastOperation, summarizeString, Term } from '../src/index.js';
import { applyCast, checkClaims, evaluateTerm, Fields, OutOfRange, TxEnv } from './evaluate.js';

const fields = (value: bigint, extra: Partial<Fields> = {}): Fields => ({
  value,
  lockingBytecode: '51',
  tokenCategory: '',
  tokenAmount: 0n,
  nftCommitment: '',
  ...extra,
});
const env = (outputs: Fields[], params: TxEnv['params'] = {}): TxEnv => ({
  inputs: [fields(100000n, { sequenceNumber: 7n, outpointIndex: 1n, outpointTransactionHash: 'aa', unlockingBytecode: '' })],
  outputs,
  active: 0,
  locktime: 0n,
  version: 2n,
  params,
  signers: {},
});
const scope = (e: TxEnv): Parameters<typeof evaluateTerm>[1] => ({ ...e, definitions: {}, counters: new Map() });
const int = (v: number): Term => ({ t: 'int', value: String(v) });
const bytes = (hex: string): Term => ({ t: 'bytes', hex });

describe('the claim evaluator', () => {
  it('computes arithmetic, concatenation and comparisons as the VM does', () => {
    const s = scope(env([]));
    expect(evaluateTerm({ t: 'binary', op: '/', left: int(-7), right: int(2) }, s)).toEqual(-3n);
    expect(evaluateTerm({ t: 'binary', op: '+', left: bytes('01'), right: bytes('02') }, s)).toEqual('0102');
    expect(evaluateTerm({ t: 'binary', op: '+', left: { t: 'bool', value: true }, right: int(1) }, s)).toEqual(2n);
    expect(evaluateTerm({ t: 'binary', op: '==', left: bytes('e803'), right: int(1000) }, s)).toBe(true);
  });

  it('applies casts as cashc emits them', () => {
    const cast = (type: string, from: string, opcode: CastOperation['opcode']): CastOperation => ({
      type,
      from,
      unsafe: false,
      opcode,
      injective: opcode !== 'OP_BIN2NUM',
    });
    expect(applyCast(cast('int', 'bytes', 'OP_BIN2NUM'), '0500')).toEqual(5n);
    expect(applyCast(cast('bool', 'int', 'OP_0NOTEQUAL'), 5n)).toBe(true);
    expect(applyCast(cast('bytes4', 'int', 'OP_NUM2BIN'), -1n)).toEqual('01000080');
    expect(() => applyCast(cast('bytes1', 'int', 'OP_NUM2BIN'), 1000n)).toThrow(OutOfRange);
  });

  it('judges a true claim as holding and a false one as violated', () => {
    const f = summarizeString('contract T() { function f() { require(tx.outputs[0].value == 1000); } }').functions[0];
    expect(checkClaims(f, env([fields(1000n)])).map((c) => c.verdict)).toEqual(['holds']);
    expect(checkClaims(f, env([fields(999n)])).map((c) => c.verdict)).toEqual(['violated']);
    // the subject does not exist: the check would have failed in the VM
    expect(checkClaims(f, env([])).map((c) => c.verdict)).toEqual(['violated']);
  });

  const tampered = (term: Term): ReturnType<typeof checkClaims> => {
    const f = summarizeString('contract T() { function f() { require(tx.outputs[0].value == 1000); } }').functions[0];
    const entry = f.outputs[0].fields.find((x) => x.field === 'value')!.entries[0] as { valueTerm: Term };
    entry.valueTerm = term;
    return checkClaims(f, env([fields(1000n)]));
  };

  it('fails a claim that contains an unknown value', () => {
    expect(tampered({ t: 'unknown', text: 'x' }).map((c) => c.verdict)).toEqual(['violated']);
  });

  it('fails a claim that mentions a loop counter out of scope', () => {
    expect(tampered({ t: 'loopCounter', name: 'i', loopLine: 1, loopId: 1 }).map((c) => c.verdict)).toEqual(['violated']);
  });

  it('never lets a claim with an unsupported operation pass', () => {
    const verdicts = tampered({ t: 'unary', op: '~', operand: int(1) }).map((c) => c.verdict);
    expect(verdicts).toEqual(['notEvaluated']);
  });
});
