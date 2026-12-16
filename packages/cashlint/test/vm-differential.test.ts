// VM-differential test: the summary's claims against the VM. For every contract below an honest transaction is built
// and accepted; then, for every claim of the summary of the form "this field equals X" with no condition, no
// projection and a constant, copied, expression or argument value, the field is changed in the transaction and the
// VM must reject it; the same for count bounds and a fixed active input index. A permissive twin of the contract
// confirms that each changed transaction is otherwise valid, so a rejection is due to the contract's checks.
//
// The corpus holds the shapes of an earlier review (including four contracts that made the summary claim too much
// before the fixes), the shapes of every soundness finding, and the fixture contracts.
import { hexToBin } from '@bitauth/libauth';
import { FunctionSummary, PositionSummary, summarizeFile, summarizeString } from '../src/index.js';
import { fixture } from './helpers.js';
import { alice, bob, CAT, CAT2, evaluate, ft, InputSpec, mallory, nft, OutputSpec, permissiveTwin, TxSpec } from './vm.js';

interface Spec extends TxSpec {
  name: string;
  // why the contract is in the corpus, for those that made the summary claim too much before the fixes
  seeded?: string;
}

const S: InputSpec = { self: true };
const selfToken = (commitment = 'aa', capability: 'none' | 'mutable' | 'minting' = 'minting', amount = 0n): InputSpec => ({
  self: true,
  token: nft(commitment, capability, CAT, amount),
});
const o = (amount: bigint, to: OutputSpec['to'] = bob, token?: OutputSpec['token']): OutputSpec => ({ to, amount, token });
const L1 = `${'00'.repeat(31)}01`;
const L2 = `${'00'.repeat(31)}02`;
const chain = (n: number): string =>
  Array.from({ length: n }, (_, i) =>
    i === n - 1
      ? `function h${n}(int v) { require(tx.outputs[0].value == v); }`
      : `function h${i + 1}(int v) { h${i + 2}(v); require(v > 0); }`,
  ).join('\n');
const contract = (body: string, params = ''): string => `contract T(${params}) { ${body} }`;
const withHelpers = (helpers: string, body: string): string => `${helpers}\n${contract(body)}`;

const specs: Spec[] = [
  // ---- shapes of the earlier review
  {
    name: 'basic',
    src: contract(
      `function f() { require(tx.outputs[0].value == 1000);
        require(tx.outputs[0].lockingBytecode == new LockingBytecodeP2PKH(pkh)); }`,
      'bytes20 pkh',
    ),
    fn: 'f',
    ctor: [alice.pkh],
    inputs: [S],
    outputs: [o(1000n, alice)],
  },
  {
    name: 'recreate',
    src: contract(
      `function f() { require(this.activeInputIndex == 0);
        require(tx.outputs[0].lockingBytecode == tx.inputs[this.activeInputIndex].lockingBytecode);
        require(tx.outputs[0].value == tx.inputs[this.activeInputIndex].value - 1000);
        require(tx.outputs[0].tokenCategory == 0x); }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(99000n, 'self')],
  },
  {
    name: 'branchBoth',
    src: contract(
      `function f(bool x) { if (x) { require(tx.outputs[0].value == 1000);
        require(tx.outputs[0].lockingBytecode == new LockingBytecodeP2PKH(pkh)); } else {
        require(tx.outputs[0].value == 1000); } }`,
      'bytes20 pkh',
    ),
    fn: 'f',
    ctor: [alice.pkh],
    args: [false],
    inputs: [S],
    outputs: [o(1000n)],
  },
  {
    name: 'nestedIf',
    src: contract(
      `function f(int a) { if (a > 1) { if (a > 2) { require(tx.outputs[0].value == 1000); } else {
        require(tx.outputs[0].value == 1000); } } else { require(tx.outputs[0].value == 1000); } }`,
    ),
    fn: 'f',
    args: [2n],
    inputs: [S],
    outputs: [o(1000n)],
  },
  {
    name: 'elseIfChain',
    src: contract(
      `function f(int a) { if (a == 1) { require(tx.outputs[0].value == 1000); } else if (a == 2) {
        require(tx.outputs[0].value == 1000); } else { require(tx.outputs[0].value == 1000); } }`,
    ),
    fn: 'f',
    args: [7n],
    inputs: [S],
    outputs: [o(1000n)],
  },
  {
    name: 'ifNoElse',
    src: contract(
      'function f(bool x) { if (x) { require(tx.outputs[1].value == 2000); } require(tx.outputs[0].value == 1000); }',
    ),
    fn: 'f',
    args: [false],
    inputs: [S],
    outputs: [o(1000n), o(2345n)],
  },
  {
    name: 'reassign',
    src: contract(
      `function f() { int v = tx.inputs[this.activeInputIndex].value; v = v - 1000; int w = v; v = 5000;
        require(tx.outputs[0].value == w - 50000); require(tx.outputs[1].value == v); v += 1; v++;
        require(tx.outputs[2].value == v); }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(49000n), o(5000n), o(5002n)],
  },
  {
    name: 'helper',
    src: withHelpers(
      'function chk(int i, int v) { require(tx.outputs[i].value == v); }',
      'function f() { chk(0, 1000); chk(1, 2000); require(tx.outputs.length == 2); }',
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n), o(2000n)],
  },
  {
    name: 'depth9',
    src: `${chain(9)} ${contract('function f() { h1(1000); require(tx.outputs.length == 1); }')}`,
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n)],
  },
  {
    name: 'helperBool',
    src: withHelpers(
      'function ok(int i) returns (bool) { return tx.outputs[i].value == 1000; }',
      'function f() { require(ok(0)); bool b = ok(1); require(b); }',
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n), o(1000n)],
  },
  {
    name: 'helperRet',
    src: withHelpers(
      `function amt() returns (int) { require(tx.outputs.length == 2);
        return tx.inputs[this.activeInputIndex].value - 1000; }`,
      'function f() { int a = amt(); require(tx.outputs[0].value == a - 50000); }',
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(49000n), o(1000n)],
  },
  {
    name: 'unrolled',
    src: contract('function f() { for (int i = 0; i <= 2; i++) { require(tx.outputs[i].value == 1000 * (i + 1)); } }'),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n), o(2000n), o(3000n)],
  },
  {
    name: 'unrolledWhileDec',
    src: contract(
      `function f() { int k = 3; while (k > 0) { k = k - 1; require(tx.outputs[k].tokenCategory == 0x); } require(k == 0);
        }`,
    ),
    fn: 'f',
    inputs: [selfToken()],
    outputs: [o(1000n), o(1000n), o(1000n), o(1000n, bob, nft('aa', 'minting'))],
  },
  {
    name: 'countedAll',
    src: contract(
      'function f() { for (int i = 0; i < tx.outputs.length; i++) { require(tx.outputs[i].tokenCategory == 0x); } }',
    ),
    fn: 'f',
    inputs: [selfToken()],
    outputs: [o(1000n), o(1000n), o(1000n)],
  },
  {
    name: 'countedFrom1',
    src: contract(
      `function f() { int i = 1; while (i < tx.outputs.length) { require(tx.outputs[i].value == 1000); i = i + 1; }
        require(tx.outputs[0].value == 5000); }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(5000n), o(1000n), o(1000n)],
  },
  {
    name: 'countedTwoFields',
    src: contract(
      `function f() { for (int i = 0; i < tx.outputs.length; i = i + 1) {
        require(tx.outputs[i].lockingBytecode == new LockingBytecodeP2PKH(pkh)); require(tx.outputs[i].tokenAmount == 0);
        require(tx.outputs[i].value == 1000); } }`,
      'bytes20 pkh',
    ),
    fn: 'f',
    ctor: [alice.pkh],
    inputs: [selfToken()],
    outputs: [o(1000n, alice), o(1000n, alice)],
  },
  {
    name: 'nestedLoops',
    src: contract(
      `function f() { for (int a = 0; a < 2; a++) { for (int b = 0; b < tx.outputs.length; b++) {
        require(tx.outputs[b].value == 1000 + a - a); } } }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n), o(1000n)],
  },
  {
    name: 'tokenSame',
    src: contract(
      `function f() { require(tx.outputs[0].tokenCategory == tx.inputs[this.activeInputIndex].tokenCategory);
        require(tx.outputs[0].tokenAmount == tx.inputs[this.activeInputIndex].tokenAmount);
        require(tx.outputs[0].nftCommitment == tx.inputs[this.activeInputIndex].nftCommitment); }`,
    ),
    fn: 'f',
    inputs: [selfToken()],
    outputs: [o(1000n, bob, nft('aa', 'minting'))],
  },
  {
    name: 'tokenConst',
    src: contract(
      `function f() { require(tx.outputs[0].tokenCategory == cat + 0x01); require(tx.outputs[0].nftCommitment == 0x0102);
        require(tx.outputs[0].tokenAmount == 0); require(tx.outputs[1].tokenCategory == cat);
        require(tx.outputs[1].tokenAmount == 500); }`,
      'bytes32 cat',
    ),
    fn: 'f',
    ctor: [hexToBin(CAT)],
    inputs: [selfToken('aa', 'minting', 500n)],
    outputs: [o(1000n, bob, nft('0102', 'mutable')), o(1000n, bob, ft(500n))],
  },
  {
    name: 'tokenNone',
    src: contract(
      'function f() { require(tx.outputs[0].tokenCategory == 0x); require(tx.outputs[1].tokenCategory == 0x); }',
    ),
    fn: 'f',
    inputs: [selfToken()],
    outputs: [o(1000n), o(1000n), o(1000n, bob, nft('aa', 'minting'))],
  },
  {
    name: 'tokenDerived',
    src: contract(
      `function f() {
        require(tx.outputs[0].tokenCategory == tx.inputs[this.activeInputIndex].tokenCategory.split(32)[0] + 0x01);
        bytes a, bytes b = tx.inputs[this.activeInputIndex].nftCommitment.split(1);
        require(tx.outputs[0].nftCommitment == b + a); }`,
    ),
    fn: 'f',
    inputs: [selfToken('0a0b')],
    outputs: [o(1000n, bob, nft('0b0a', 'mutable'))],
  },
  {
    name: 'counts',
    src: contract(
      `function f() { require(tx.outputs.length == 2); require(tx.inputs.length == 1);
        require(tx.outputs[1].value == 1000); }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(3000n), o(1000n)],
  },
  {
    name: 'countMax',
    src: contract(
      `function f() { require(tx.outputs.length < 3); require(2 >= tx.inputs.length); require(tx.outputs.length >= 2);
        require(tx.outputs[0].value == 1000); }`,
    ),
    fn: 'f',
    inputs: [S, { from: mallory }],
    outputs: [o(1000n), o(1000n)],
  },
  {
    name: 'pin1',
    src: contract(
      `function f() { require(this.activeInputIndex == 1); require(tx.outputs[this.activeInputIndex].value == 1000);
        require(tx.outputs[this.activeInputIndex - 1].value == 2000); }`,
    ),
    fn: 'f',
    inputs: [{ from: mallory }, S],
    outputs: [o(2000n), o(1000n)],
  },
  {
    name: 'activeRel',
    src: contract(
      `function f() {
        require(tx.outputs[this.activeInputIndex].lockingBytecode == tx.inputs[this.activeInputIndex].lockingBytecode);
        require(tx.outputs[this.activeInputIndex + 1].value == 1000);
        require(tx.outputs[1 + this.activeInputIndex + 1].value == 2000); }`,
    ),
    fn: 'f',
    inputs: [{ from: mallory }, S],
    outputs: [o(1000n), o(5000n, 'self'), o(1000n), o(2000n)],
  },
  {
    name: 'constant',
    src: withHelpers(
      'int constant FEE = 1000;',
      'function f() { require(tx.outputs[0].value == tx.inputs[this.activeInputIndex].value - FEE * 2); }',
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(98000n)],
  },
  {
    name: 'multiFnB',
    src: contract(
      `function a() { require(tx.outputs[0].value == 1000); require(this.activeInputIndex == 0);
        require(tx.outputs.length == 1); } function b() { require(tx.outputs[1].value == 2000); }`,
    ),
    fn: 'b',
    inputs: [{ from: mallory }, S],
    outputs: [o(1234n), o(2000n), o(1000n)],
  },
  {
    name: 'boolLocal',
    src: contract(
      `function f() { bool ok = tx.outputs[0].value == 1000; bool ok2 = ok; require(ok2);
        bool n = tx.outputs[1].value != 2000; n = !n; require(n); }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n), o(2000n)],
  },
  {
    name: 'negations',
    src: contract(
      `function f() { require(!!(tx.outputs[0].value == 1000)); require(!(tx.outputs[1].value != 2000));
        require(!(tx.outputs[2].value != 1000 || tx.outputs[3].value != 2000));
        require(tx.outputs[4].value == 1000 && tx.outputs[5].value == 2000); }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n), o(2000n), o(1000n), o(2000n), o(1000n), o(2000n)],
  },
  {
    name: 'flipped',
    src: contract(
      `function f() { require(1000 == tx.outputs[0].value);
        require(tx.inputs[this.activeInputIndex].lockingBytecode == tx.outputs[0].lockingBytecode);
        require(0x == tx.outputs[0].tokenCategory); }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n, 'self')],
  },
  {
    name: 'outEqOut',
    src: contract(
      `function f() { require(tx.outputs[0].value == tx.outputs[1].value);
        require(tx.outputs[1].lockingBytecode == tx.outputs[0].lockingBytecode); }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n), o(1000n)],
  },
  {
    name: 'in0NoPin',
    src: contract(
      `function f() { require(tx.outputs[0].value == tx.inputs[0].value - 1000);
        require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode); }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(99000n, 'self')],
  },
  {
    name: 'idxLocal',
    src: contract(
      `function f() { int k = 1; k = k + 1; require(tx.outputs[k].value == 1000); k--;
        require(tx.outputs[k].value == 2000); require(tx.outputs[tx.inputs.length * 0].value == 3000); }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(3000n), o(2000n), o(1000n)],
  },
  {
    name: 'branchArithmetic',
    src: contract(
      'function f() { int v = 1000; if (tx.inputs[0].value > 5000) { v = v * 2; } require(tx.outputs[0].value == v + 1); }',
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(2001n)],
  },
  {
    name: 'castBytes',
    src: contract(
      `function f() { require(bytes(tx.outputs[0].nftCommitment) == 0x0102);
        require(bytes(tx.outputs[0].value) == bytes(1000)); require(int(tx.outputs[1].value) == 2000); }`,
    ),
    fn: 'f',
    inputs: [selfToken('aa', 'minting')],
    outputs: [o(1000n, bob, nft('0102', 'mutable')), o(2000n)],
  },
  {
    name: 'burnOut',
    src: contract(
      `function f() { require(tx.outputs[0].value == 1000);
        require(tx.outputs[1].lockingBytecode == new LockingBytecodeNullData([0x6d02, bytes('hi')]));
        require(tx.outputs[1].value == 0); }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n), { to: mallory, amount: 0n, opReturn: ['0x6d02', 'hi'] }],
  },
  {
    name: 'tupleSwap',
    src: contract(
      `function f() { bytes a, bytes b = tx.inputs[this.activeInputIndex].nftCommitment.split(1); a, b = b.split(1);
        require(tx.outputs[0].nftCommitment == a); require(tx.outputs[1].nftCommitment == b); }`,
    ),
    fn: 'f',
    inputs: [selfToken('0a0b0c')],
    outputs: [o(1000n, bob, nft('0b', 'mutable')), o(1000n, bob, nft('0c', 'mutable'))],
  },
  {
    name: 'scoping',
    src: contract(
      `function f(int n) { int x = 1000; if (n > 0) { int y = 5; x = x + y; } if (n > 3) { int y = 7; x = x + y; }
        require(tx.outputs[0].value == x); int z = x; x = 0; require(tx.outputs[1].value == z + x); }`,
    ),
    fn: 'f',
    args: [2n],
    inputs: [S],
    outputs: [o(1005n), o(1005n)],
  },
  {
    name: 'shortCircuitConst',
    src: contract(
      `function f() { bool t = true; require(t && tx.outputs[0].value == 1000); if (!t) {
        require(tx.outputs[0].value == 5); } }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n)],
  },
  {
    name: 'sigAndCov',
    src: contract(
      `function f(sig s) { require(checkSig(s, pk)); require(tx.outputs[0].value == 1000);
        require(tx.outputs.length == 1); }`,
      'pubkey pk',
    ),
    fn: 'f',
    ctor: [alice.pub],
    args: [alice.template],
    inputs: [S],
    outputs: [o(1000n)],
  },

  // ---- shapes that made the summary claim too much before the fixes (the earlier review's seeded bugs)
  {
    name: 'forBodyInc',
    seeded: 'B1: the body also increments the counter',
    src: contract(
      `function f() { for (int i = 0; i < tx.outputs.length; i = i + 1) { require(tx.outputs[i].value == 1000); i = i + 1;
        } require(tx.outputs.length > 0); }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n), o(1000n), o(1000n)],
  },
  {
    name: 'loopFixed',
    seeded: 'B2: fixed-index checks inside a loop that runs zero times',
    src: contract(
      `function f(int n) { for (int i = 0; i < n; i = i + 1) { require(tx.outputs[0].value == 1000);
        require(tx.outputs.length == 1); require(this.activeInputIndex == 0); } require(n >= 0); }`,
    ),
    fn: 'f',
    args: [0n],
    inputs: [S],
    outputs: [o(1000n)],
  },
  {
    name: 'keyCollide2',
    seeded: 'B3: conditions compared by shortened text',
    src: contract(
      `function f() { if (tx.inputs[0].nftCommitment == 0x${L1}) { require(tx.outputs[0].value == 1000); }
        if (tx.inputs[0].nftCommitment != 0x${L2}) { require(tx.outputs[0].value == 1000); }
        require(tx.outputs.length == 1); }`,
    ),
    fn: 'f',
    inputs: [selfToken(L2)],
    outputs: [o(1000n)],
  },
  {
    name: 'paramA',
    seeded: 'B5: an argument named A read as the active input index',
    src: contract(
      `function f(int A) { require(tx.outputs[A].value == 1000);
        require(tx.outputs[this.activeInputIndex].lockingBytecode == tx.inputs[this.activeInputIndex].lockingBytecode); }`,
    ),
    fn: 'f',
    args: [1n],
    inputs: [S],
    outputs: [o(1000n, 'self'), o(1000n)],
  },

  // ---- shapes of the other findings
  {
    name: 'keyCollide',
    seeded: 'B3: a branch value merged by shortened text',
    src: contract(
      `function f(bool flag) { bytes32 expected = 0x${L1}; if (flag) { expected = 0x${L2}; }
        require(tx.outputs[0].nftCommitment == expected); }`,
    ),
    fn: 'f',
    args: [true],
    inputs: [selfToken()],
    outputs: [o(1000n, bob, nft(L2, 'mutable'))],
  },
  {
    name: 'loopOtherIndex',
    seeded: 'F1: a loop-carried index other than the counter',
    src: contract(
      `function f(int n) { int j = 1; for (int i = 0; i < n; i = i + 1) { require(tx.outputs[j].value == 1000); j = j + 1;
        } require(n >= 0); }`,
    ),
    fn: 'f',
    args: [2n],
    inputs: [S],
    outputs: [o(3000n), o(1000n), o(1000n)],
  },
  {
    name: 'loopStep2',
    seeded: 'B1: a step other than +1',
    src: contract(
      'function f() { for (int i = 0; i < tx.outputs.length; i = i + 2) { require(tx.outputs[i].value == 1000); } }',
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n), o(5000n), o(1000n)],
  },
  {
    name: 'loopCovered',
    seeded: 'B6: a loop over fewer outputs than the bound',
    src: contract(
      `function f(int n) { require(tx.outputs.length <= 3); for (int i = 0; i < n; i = i + 1) {
        require(tx.outputs[i].value == 1000); } }`,
    ),
    fn: 'f',
    args: [1n],
    inputs: [S],
    outputs: [o(1000n), o(3000n), o(4000n)],
  },
  {
    name: 'depth12',
    seeded: 'D1: helpers nested deeper than 10',
    src: `${chain(12)} ${contract('function f() { h1(1000); require(tx.outputs.length == 1); }')}`,
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n)],
  },
  {
    name: 'countNe',
    seeded: 'D4: a count check not folded into a bound',
    src: contract('function f() { require(tx.outputs.length != 2); require(tx.outputs[0].value == 1000); }'),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n)],
  },
  {
    name: 'doWhileHelper',
    seeded: 'D2: a helper in a do-while condition',
    src: withHelpers(
      'function chk(int i) returns (bool) { require(tx.outputs[0].value == 1000); return i < 3; }',
      'function f() { int i = 0; do { i = i + 1; } while (chk(i)); require(i > 0); }',
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n)],
  },
  {
    name: 'forUpdateHelper',
    seeded: 'D3: a helper in a for-update',
    src: withHelpers(
      'function bump(int i) returns (int) { require(tx.outputs[0].value == 1000); return i + 1; }',
      'function f() { int s = 0; for (int i = 0; i < 2; i = bump(i)) { s = s + i; } require(s >= 0); }',
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n)],
  },
  {
    name: 'lengthOfPart',
    seeded: 'B4: the length of a split part',
    src: contract('function f() { require(tx.outputs[0].nftCommitment.split(1)[1].length == 2); }'),
    fn: 'f',
    inputs: [selfToken()],
    outputs: [o(1000n, bob, nft('0a0b0c', 'mutable'))],
  },
  {
    name: 'selfComparison',
    seeded: 'I1: a value compared with itself',
    src: contract(
      'function f() { require(tx.outputs[0].value == tx.outputs[0].value); require(tx.outputs[1].value == 1000); }',
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(4321n), o(1000n)],
  },
  {
    name: 'trueOr',
    seeded: 'I4: true || X',
    src: contract('function f() { require(true || tx.outputs[0].value == 5); require(tx.outputs[1].value == 1000); }'),
    fn: 'f',
    inputs: [S],
    outputs: [o(4321n), o(1000n)],
  },
  {
    name: 'accumulator',
    seeded: 'F1: an accumulator inside a counted loop',
    src: contract(
      `function f() { int total = 0; for (int i = 0; i < tx.outputs.length; i = i + 1) {
        total = total + tx.outputs[i].value; require(tx.outputs[i].value == 1000); }
        require(total == 1000 * tx.outputs.length); }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n), o(1000n)],
  },

  // ---- fixture contracts
  {
    name: 'fixture locals',
    file: fixture('shapes/locals.cash'),
    fn: 'spend',
    ctor: [hexToBin(CAT)],
    inputs: [{ self: true, token: ft(100n) }, { from: alice }],
    outputs: [o(1000n), o(1000n), o(99000n, bob, ft(100n)), o(1000n)],
  },
  {
    name: 'fixture branch-index',
    file: fixture('shapes/branch-index.cash'),
    fn: 'spend',
    ctor: [alice.pkh],
    args: [false],
    inputs: [S],
    outputs: [o(50000n, 'self'), o(1000n, alice)],
  },
  {
    name: 'fixture cursor',
    file: fixture('shapes/cursor.cash'),
    fn: 'spend',
    ctor: [hexToBin(CAT2)],
    args: [0n],
    inputs: [{ self: true, token: ft(100n) }],
    outputs: [o(1000n), o(1000n), o(1000n, bob, ft(100n))],
  },
  {
    name: 'fixture counted-loop',
    file: fixture('shapes/counted-loop.cash'),
    fn: 'spend',
    ctor: [hexToBin(CAT2)],
    inputs: [S],
    outputs: [o(1000n), o(1000n), o(1000n)],
  },
  {
    name: 'fixture helpers',
    file: fixture('shapes/helpers.cash'),
    fn: 'spend',
    inputs: [S, { from: alice }],
    outputs: [o(100000n, 'self'), o(1000n)],
  },
  {
    name: 'fixture imports',
    file: fixture('shapes/imports.cash'),
    fn: 'spend',
    ctor: [hexToBin(CAT)],
    inputs: [selfToken('aa', 'mutable')],
    outputs: [o(1000n, bob, nft('aa', 'mutable'))],
  },
  {
    name: 'fixture boolean',
    file: fixture('shapes/boolean.cash'),
    fn: 'spend',
    ctor: [alice.pkh, bob.pkh, hexToBin(CAT)],
    inputs: [S],
    outputs: [o(2000n, alice), o(1000n), o(1000n), o(1000n)],
  },
  {
    name: 'fixture conservation',
    file: fixture('shapes/conservation.cash'),
    fn: 'spend',
    inputs: [{ self: true, token: ft(100n) }],
    outputs: [o(95000n, 'self', ft(60n)), o(1000n, bob, ft(40n))],
  },
  {
    name: 'fixture multi refresh',
    file: fixture('shapes/multi.cash'),
    fn: 'refresh',
    ctor: [alice.pub, bob.pkh],
    args: [alice.template],
    inputs: [S],
    outputs: [o(99500n, 'self')],
  },
  {
    name: 'fixture split-slice',
    file: fixture('shapes/split-slice.cash'),
    fn: 'spend',
    ctor: [hexToBin(CAT)],
    inputs: [selfToken('0701000000', 'mutable')],
    outputs: [o(1000n, bob, nft('0702000000', 'mutable'))],
  },
  {
    name: 'fixture escrow-shared',
    file: fixture('observations/escrow-shared.cash'),
    fn: 'spend',
    ctor: [alice.pkh, bob.pkh],
    args: [alice.pub, alice.template],
    inputs: [S],
    outputs: [o(99000n)],
  },
  {
    name: 'fixture escrow-single-input',
    file: fixture('observations/escrow-single-input.cash'),
    fn: 'spend',
    ctor: [alice.pkh, bob.pkh],
    args: [alice.pub, alice.template],
    inputs: [S],
    outputs: [o(99000n)],
  },
  {
    name: 'fixture role-commitment',
    file: fixture('observations/role-commitment.cash'),
    fn: 'spend',
    ctor: [hexToBin(CAT)],
    inputs: [S, { from: alice, token: nft('01') }],
    outputs: [o(1000n)],
  },
];

// ------------------------------------------------------------------ claims and mutations

type Mutation = [label: string, apply: (tx: TxSpec) => void];

// The claims tested: equality of a whole field, with no condition, to a value that is not a set of choices
const TESTED_STRENGTHS = ['constant', 'copiedFromInput', 'expression', 'functionArgument'];

interface Result {
  probes: number;
  invalid: number;
  held: number;
  violations: string[];
}

async function differential(spec: Spec): Promise<Result> {
  const result: Result = { probes: 0, invalid: 0, held: 0, violations: [] };
  const f = summaryOf(spec);
  const twin = { ...spec, src: permissiveTwin(spec), file: undefined };
  const probe = async (claim: string, mutate: (tx: TxSpec) => void): Promise<void> => {
    const mutated = cloneTx(spec);
    mutate(mutated);
    result.probes++;
    if (!(await evaluate({ ...mutated, src: twin.src, file: undefined })).accepted) {
      result.invalid++;
      return;
    }
    if ((await evaluate(mutated)).accepted) result.violations.push(claim);
    else result.held++;
  };
  for (const [io, positions] of [
    ['out', f.outputs],
    ['in', f.inputs],
  ] as const) {
    for (const p of positions) await probePosition(spec, io, p, probe);
  }
  for (const [claim, mutate] of countMutations(spec, f)) await probe(claim, mutate);
  return result;
}

function summaryOf(spec: Spec): FunctionSummary {
  const summary = spec.file ? summarizeFile(spec.file) : summarizeString(spec.src!);
  return summary.functions.find((f) => f.name === spec.fn)!;
}

async function probePosition(
  spec: Spec,
  io: 'in' | 'out',
  p: PositionSummary,
  probe: (claim: string, mutate: (tx: TxSpec) => void) => Promise<void>,
): Promise<void> {
  const list = io === 'out' ? spec.outputs : spec.inputs;
  for (const field of p.fields) {
    for (const e of field.entries) {
      if (
        e.status !== 'constrained' ||
        e.operator !== '==' ||
        e.projection ||
        e.condition ||
        !TESTED_STRENGTHS.includes(e.strength)
      )
        continue;
      for (const n of indicesOf(spec, p).filter((i) => i >= 0 && i < list.length)) {
        const mutations =
          io === 'out' ? outputMutations(field.field, spec.outputs[n]) : inputMutations(field.field, spec.inputs[n]);
        for (const [label, mutate] of mutations) {
          const value = 'value' in e ? e.value : '';
          const claim = `${io}[${p.label}].${field.field} == ${value} [${e.strength}], mutation ${io}[${n}] ${label}`;
          await probe(claim, (tx) => mutate(tx, n));
        }
      }
    }
  }
}

function indicesOf(spec: Spec, p: PositionSummary): number[] {
  const index = p.index;
  if (index.kind === 'fixed') return [index.index];
  if (index.kind === 'activeRelative') return [spec.inputs.findIndex((i) => i.self) + index.offset];
  if (index.kind === 'loop' && /^\d+$/.test(index.from) && index.to === 'tx.outputs.length') {
    const from = Number(index.from) + index.offset;
    return Array.from({ length: Math.max(0, spec.outputs.length - from) }, (_, i) => from + i);
  }
  return [];
}

type IndexedMutation = [label: string, apply: (tx: TxSpec, n: number) => void];

function outputMutations(field: string, output: OutputSpec): IndexedMutation[] {
  const token = output.token;
  const at = (apply: (x: OutputSpec) => void) => (tx: TxSpec, n: number) => apply(tx.outputs[n]);
  switch (field) {
    case 'value':
      return output.opReturn ? [] : [['value + 7', at((x) => void (x.amount += 7n))]];
    case 'lockingBytecode':
      return [
        [
          'other recipient',
          at((x) =>
            Object.assign(x, {
              to: x.to === mallory ? bob : mallory,
              opReturn: undefined,
              amount: x.opReturn ? 1000n : x.amount,
            }),
          ),
        ],
      ];
    case 'tokenCategory':
      return token
        ? [
            ['no token', at((x) => void (x.token = undefined))],
            ...(token.nft
              ? [
                  [
                    'other capability',
                    at((x) => void (x.token!.nft!.capability = token.nft!.capability === 'none' ? 'mutable' : 'none')),
                  ] as IndexedMutation,
                ]
              : []),
          ]
        : [
            ['add an NFT', at((x) => void (x.token = nft('', 'none')))],
            ['add a mutable NFT', at((x) => void (x.token = nft('', 'mutable')))],
          ];
    case 'tokenAmount':
      return token
        ? [['amount + 3', at((x) => void (x.token!.amount += 3n))]]
        : [['add 3 fungible tokens', at((x) => void (x.token = ft(3n)))]];
    case 'nftCommitment':
      if (token?.nft) return [['commitment + ff', at((x) => void (x.token!.nft!.commitment += 'ff'))]];
      return [
        [
          'add an NFT with commitment ee',
          at(
            (x) =>
              void (x.token = {
                ...(x.token ?? { category: CAT, amount: 0n }),
                nft: { capability: 'none', commitment: 'ee' },
              }),
          ),
        ],
      ];
    default:
      return [];
  }
}

// Inputs of an actor can be changed freely; the contract's own inputs keep their locking bytecode
function inputMutations(field: string, input: InputSpec): IndexedMutation[] {
  const at = (apply: (x: InputSpec) => void) => (tx: TxSpec, n: number) => apply(tx.inputs[n]);
  switch (field) {
    case 'value':
      return [['value + 7', at((x) => void (x.sats = (x.sats ?? 100_000n) + 7n))]];
    case 'lockingBytecode':
      return input.self ? [] : [['other owner', at((x) => void (x.from = x.from === bob ? mallory : bob))]];
    case 'tokenCategory':
      return input.token
        ? [['other category', at((x) => void (x.token!.category = CAT2))]]
        : [['add an NFT', at((x) => void (x.token = nft('', 'none')))]];
    case 'tokenAmount':
      return [
        [
          'amount + 3',
          at((x) => void (x.token = { ...(x.token ?? { category: CAT }), amount: (x.token?.amount ?? 0n) + 3n })),
        ],
      ];
    case 'nftCommitment':
      return input.token?.nft ? [['commitment + ff', at((x) => void (x.token!.nft!.commitment += 'ff'))]] : [];
    default:
      return [];
  }
}

// Count bounds and a fixed active input index, each broken by one change
function countMutations(spec: Spec, f: FunctionSummary): Mutation[] {
  const mutations: Mutation[] = [];
  const { outputCount: oc, inputCount: ic } = f;
  if (oc.max !== null && spec.outputs.length === oc.max)
    mutations.push([`output count <= ${oc.max}, one more output`, (tx) => void tx.outputs.push(o(1000n, mallory))]);
  if (oc.min !== null && oc.min > 1 && spec.outputs.length === oc.min)
    mutations.push([`output count >= ${oc.min}, one fewer`, (tx) => void tx.outputs.pop()]);
  if (ic.max !== null && spec.inputs.length === ic.max)
    mutations.push([`input count <= ${ic.max}, one more input`, (tx) => void tx.inputs.push({ from: mallory })]);
  if (ic.min !== null && ic.min > 1 && spec.inputs.length === ic.min) {
    mutations.push([
      `input count >= ${ic.min}, one fewer`,
      (tx) =>
        void tx.inputs.splice(
          tx.inputs.findIndex((i) => !i.self),
          1,
        ),
    ]);
  }
  if (f.activeInputIndex.kind === 'fixed') {
    mutations.push([
      `active input index == ${f.activeInputIndex.index}, shifted by one`,
      (tx) => void tx.inputs.unshift({ from: mallory }),
    ]);
  }
  return mutations;
}

function cloneTx(spec: TxSpec): TxSpec {
  const token = <T extends { token?: OutputSpec['token'] }>(x: T): T => ({
    ...x,
    token: x.token ? { ...x.token, nft: x.token.nft ? { ...x.token.nft } : undefined } : undefined,
  });
  return { ...spec, inputs: spec.inputs.map(token), outputs: spec.outputs.map(token) };
}

// ------------------------------------------------------------------ tests

describe('VM differential: no claim of the summary is contradicted by the VM', () => {
  const totals = { probes: 0, invalid: 0, held: 0 };

  it.each(specs.map((spec) => [spec.name, spec] as const))('%s', async (_name, spec) => {
    expect(await evaluate(spec)).toEqual({ accepted: true });
    const result = await differential(spec);
    expect(result.violations).toEqual([]);
    totals.probes += result.probes;
    totals.invalid += result.invalid;
    totals.held += result.held;
  });

  it('tests a meaningful number of claims', () => {
    expect(totals.held).toBeGreaterThan(100);
    expect(totals.invalid).toBeLessThan(totals.probes / 4);
  });
});

describe('VM differential: the seeded shapes are not claimed as before', () => {
  const claimsOf = (name: string): FunctionSummary => summaryOf(specs.find((s) => s.name === name)!);

  it('does not claim fixed-index checks inside a loop that may not run', () => {
    const f = claimsOf('loopFixed');
    expect(f.outputCount.exact).toBeNull();
    expect(f.activeInputIndex.kind).toEqual('free');
  });

  it('does not claim a loop with a body increment covers every output', () => {
    expect(claimsOf('forBodyInc').outputs.some((p) => p.index.kind === 'loop')).toBe(false);
  });

  it('does not read an argument named A as the active input index', () => {
    expect(claimsOf('paramA').outputs.map((p) => p.index.kind)).toEqual(['expression', 'activeRelative']);
  });
});
