import type { ProofObligation } from '@cashscript/utils';
import { compileString } from '../src/index.js';

const STRUCT = 'struct State { bytes4 id; uint32 credit; bytes memo; }';

const obligationsOf = (source: string, files: Record<string, string> = {}): readonly ProofObligation[] => {
  const { debug } = compileString(source, { files, warningListener: () => {} });
  return [...(debug?.proofObligations ?? []), ...(debug?.functions ?? []).flatMap((frame) => frame.proofObligations ?? [])];
};

const contract = (parameters: string, body: string): string =>
  `contract Test() { function spend(${parameters}) { ${body} } }`;

describe('proof obligations of unsafe casts', () => {
  it.each([
    ['a variable', contract('bytes x', 'bytes4 y = unsafe_bytes4(x); require(y == 0x01020304);'), 'bytes4', 4],
    ['a single byte', contract('bytes x', 'byte y = unsafe_byte(x); require(y == 0x01);'), 'bytes1', 1],
    [
      'the field of a new struct',
      STRUCT +
        contract('bytes x', 'State s = State({ id: unsafe_bytes4(x), credit: 5, memo: 0x }); require(s.credit == 5);'),
      'bytes4',
      4,
    ],
    [
      'an updated struct field',
      STRUCT + contract('State s, bytes x', 'require(s.with({ id: unsafe_bytes4(x) }).credit == 5);'),
      'bytes4',
      4,
    ],
  ])('lists an unsafe cast in %s', (_, source, type, bytes) => {
    expect(obligationsOf(source)).toEqual([expect.objectContaining({ type, kind: 'exactLength', bytes, line: 1 })]);
  });

  it('lists an unsafe cast in an imported function together with its file', () => {
    const files = { './lib.cash': 'function first(bytes x) returns (bytes4) {\n return unsafe_bytes4(x);\n}' };
    const source = `import "./lib.cash"; ${contract('bytes x, bytes y', 'require(first(x) == first(y));')}`;

    const obligations = obligationsOf(source, files);
    expect(obligations.length).toBeGreaterThan(0);
    obligations.forEach((obligation) => {
      expect(obligation).toMatchObject({ type: 'bytes4', bytes: 4, sourceFile: 'lib.cash', line: 2 });
    });
  });

  it.each([
    ['the type already has the right length', contract('bytes8 x', 'require(unsafe_bytes8(x) == 0x0102030405060708);')],
    ['the cast has no fixed length', contract('bytes8 x', 'bytes y = unsafe_bytes(x); require(y.length == 8);')],
    [
      'the length was checked before',
      contract('bytes x', 'require(x.length == 4); require(unsafe_bytes4(x) == 0x01020304);'),
    ],
  ])('lists nothing when %s', (_, source) => {
    expect(obligationsOf(source)).toEqual([]);
  });

  it('does not change the bytecode', () => {
    const { bytecode } = compileString(contract('bytes x', 'require(unsafe_bytes4(x) == 0x01020304);'));
    expect(bytecode).toEqual('01020304 OP_EQUAL');
  });

  it('lists an unsafe struct once and does not change the bytecode when it is used several times', () => {
    const struct = 'struct State { bytes2 a; bytes2 b; bytes2 c; }';
    const unsafe = struct + contract('bytes x, bytes2 v', 'require(State.unsafe(x).with({ b: v }) == 0x010209090506);');
    const certain = struct + contract('State x, bytes2 v', 'require(x.with({ b: v }) == 0x010209090506);');
    const options = { enforceFunctionParameterTypes: false };

    expect(compileString(unsafe, options).bytecode).toEqual(compileString(certain, options).bytecode);
    expect(obligationsOf(unsafe)).toEqual([expect.objectContaining({ type: 'State', bytes: 6 })]);
  });
});
