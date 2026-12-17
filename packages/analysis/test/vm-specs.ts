// The contracts of the VM-differential test, each with an honest transaction (and, where a branch or a loop needs
// it, variants that take the other paths). Contracts that the summary used to claim too much about carry `seeded`;
// contracts whose summary has no claim to test carry `absent`, which states the claim the summary must not make.
import { hexToBin } from '@bitauth/libauth';
import type { FunctionSummary } from '../src/index.js';
import { fixture } from './helpers.js';
import { alice, bob, CAT, CAT2, dataSignature, ft, InputSpec, mallory, nft, OutputSpec, TxSpec } from './vm.js';

export interface Spec extends TxSpec {
  name: string;
  // why the contract is in the corpus, for those that made the summary claim too much before the fixes
  seeded?: string;
  // run the budget scan (and the call-depth and unroll sweeps) on this contract
  scan?: boolean;
  // other honest transactions, for the other branches or loop trip counts
  variants?: Array<Pick<TxSpec, 'args' | 'inputs' | 'outputs' | 'locktime'>>;
  // a claim-absence spec: asserts what the summary must not claim (its other claims are still checked)
  absent?: (f: FunctionSummary) => void;
  // claims (by a part of their id) that the coverage requirement does not apply to, with the reason
  exempt?: Array<[pattern: string, reason: string]>;
  // count bounds are tight: padding the honest transaction to each bound must be accepted
  boundaries?: boolean;
}

// A minting NFT of CAT held by mallory: lets transactions create any token of CAT, so token claims can be broken
export const tokenSource: InputSpec = { from: mallory, token: nft('', 'minting') };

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

// A tree of helpers, each branching three ways into the next (as in the fourth review's R4-1)
const helperTree = (depth: number): string =>
  Array.from({ length: depth }, (_, i) => {
    const k = i + 1;
    const next = (arg: string, last: string): string => (k === depth ? last : `h${k + 1}(${arg})`);
    const body = `int r = 0;
    if (x > 100) { r = ${next('x - 1', 'x + 1')}; } else if (x > 50) { r = ${next('x + 2', 'x + 2')}; }
    else { r = ${next('x + 3', 'x + 3')}; }`;
    return `function h${k}(int x) returns (int) { ${body} return r + 1; }`;
  }).join('\n');

// The operands of the sequence-lock matrix, with a sequence number the lock accepts
const AGE_OPERANDS: Array<[operand: string, value: bigint]> = [
  ['0', 0n],
  ['1', 1n],
  ['65535', 65535n],
  ['65536', 65536n],
  ['65541', 65541n],
  ['4194304', 4194304n],
  ['4194309', 4194309n],
  ['4259845', 4259845n],
  ['12582917', 12582917n],
  ['2147483647', 2147483647n],
  ['2147483648', 2147483648n],
  ['6442450949', 6442450949n],
  ['30 days', 2592000n],
  ['2 weeks', 1209600n],
  ['512 seconds', 512n],
];
const acceptedSequence = (n: bigint): number => (n & (1n << 31n) ? 0 : Number((n & (1n << 22n)) | (n & 0xffffn)));

// The fifth review's shorthand: out[ in[ AI OL IL for the transaction fields
const X = (s: string): string =>
  s
    .replace(/\bout\[/g, 'tx.outputs[')
    .replace(/\bin\[/g, 'tx.inputs[')
    .replace(/\bAI\b/g, 'this.activeInputIndex')
    .replace(/\bOL\b/g, 'tx.outputs.length')
    .replace(/\bIL\b/g, 'tx.inputs.length');
const T5 = (body: string, params = '', pre = ''): string => X(`${pre}\ncontract T(${params}) {\n${body}\n}`);
// a check per branch of a condition decided by folding: a wrongly folded condition claims the other branch
const pick = (cond: string, k: number): string =>
  `if (${cond}) { require(out[${k}].value == 1000); } else { require(out[${k}].value == 2000); }`;
const outs = (n: number, v = 1000n): OutputSpec[] => Array.from({ length: n }, () => o(v));
const MF: InputSpec = { from: mallory, token: nft('', 'minting', CAT, 2000n) };
const H5 = `function big(int i) returns (bool) { int z = i; z = z + 0; z = z + 0; return tx.outputs[z].value > 5000; }
function idx(int i) returns (int) { int r = i; r = r + 1; r = r - 1; return r; }
function cnt() returns (int) { int c = 1; c = c + 1; c = c + 1; return c; }
function done(int i) returns (bool) { int z = i; z = z + 0; return z >= 2; }
function deep1(int i) returns (int) { int r = deep2(i); r = r + 0; return r; }
function deep2(int i) returns (int) { int r = deep3(i); r = r + 0; return r; }
function deep3(int i) returns (int) { int r = i; r = r + 1; return r; }
function chk(int i, int v) { int w = v; w = w + 0; require(tx.outputs[i].value == w); }`;

export const specs: Spec[] = [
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
        require(tx.outputs[0].value == 2000); } }`,
      'bytes20 pkh',
    ),
    fn: 'f',
    ctor: [alice.pkh],
    args: [false],
    inputs: [S],
    outputs: [o(2000n)],
    variants: [{ args: [true], inputs: [S], outputs: [o(1000n, alice)] }],
  },
  {
    name: 'nestedIf',
    src: contract(
      `function f(int a) { if (a > 1) { if (a > 2) { require(tx.outputs[0].value == 3000); } else {
        require(tx.outputs[0].value == 2000); } } else { require(tx.outputs[0].value == 1000); } }`,
    ),
    fn: 'f',
    args: [2n],
    inputs: [S],
    outputs: [o(2000n)],
    variants: [
      { args: [3n], inputs: [S], outputs: [o(3000n)] },
      { args: [1n], inputs: [S], outputs: [o(1000n)] },
    ],
  },
  {
    name: 'elseIfChain',
    src: contract(
      `function f(int a) { if (a == 1) { require(tx.outputs[0].value == 1000); } else if (a == 2) {
        require(tx.outputs[0].value == 2000); } else { require(tx.outputs[0].value == 3000); } }`,
    ),
    fn: 'f',
    args: [7n],
    inputs: [S],
    outputs: [o(3000n)],
    variants: [
      { args: [1n], inputs: [S], outputs: [o(1000n)] },
      { args: [2n], inputs: [S], outputs: [o(2000n)] },
    ],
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
    variants: [{ args: [true], inputs: [S], outputs: [o(1000n), o(2000n)] }],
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
    scan: true,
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
    scan: true,
    src: `${chain(9)} ${contract('function f() { h1(1000); require(tx.outputs.length == 1); }')}`,
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n)],
  },
  {
    name: 'helperBool',
    scan: true,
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
    scan: true,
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
    scan: true,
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
    scan: true,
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
    scan: true,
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
    variants: [
      { args: [0n], inputs: [S], outputs: [o(1000n), o(1000n)] },
      { args: [5n], inputs: [S], outputs: [o(1012n), o(1012n)] },
    ],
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
    variants: [{ args: [false], inputs: [selfToken()], outputs: [o(1000n, bob, nft(L1, 'mutable'))] }],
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
    absent: (f) => expect(f.outputs.some((p) => p.index.kind === 'loop')).toBe(false),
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
    scan: true,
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
    scan: true,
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
    scan: true,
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
    variants: [{ args: [true], inputs: [S], outputs: [o(1000n, alice)] }],
  },
  {
    name: 'fixture cursor',
    scan: true,
    file: fixture('shapes/cursor.cash'),
    fn: 'spend',
    ctor: [hexToBin(CAT2)],
    args: [0n],
    inputs: [{ self: true, token: ft(100n) }],
    outputs: [o(1000n), o(1000n), o(1000n, bob, ft(100n))],
    variants: [
      {
        args: [3n],
        inputs: [{ self: true, token: ft(100n) }],
        outputs: [o(1000n), o(1000n, bob, ft(3n)), o(1000n), o(1000n, bob, ft(97n))],
      },
    ],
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
    scan: true,
    file: fixture('shapes/helpers.cash'),
    fn: 'spend',
    inputs: [S, { from: alice }],
    outputs: [o(100000n, 'self'), o(1000n)],
  },
  {
    name: 'fixture imports',
    scan: true,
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
    variants: [{ inputs: [S, tokenSource], outputs: [o(2000n, bob), o(1000n, bob, nft('')), o(3000n), o(1000n)] }],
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
    variants: [
      { args: [alice.template], inputs: [{ self: true, sats: 60000n }], outputs: [o(59500n, 'self')] },
      { args: [alice.template], inputs: [{ self: true, sats: 70000n }], outputs: [o(69500n, 'self')] },
    ],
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
    variants: [
      { args: [alice.pub, alice.template], inputs: [{ self: true, sats: 60000n }], outputs: [o(59000n)] },
      { args: [alice.pub, alice.template], inputs: [{ self: true, sats: 70000n }], outputs: [o(69000n)] },
    ],
  },
  {
    name: 'fixture role-commitment',
    file: fixture('observations/role-commitment.cash'),
    fn: 'spend',
    ctor: [hexToBin(CAT)],
    inputs: [S, { from: alice, token: nft('01') }],
    outputs: [o(1000n)],
  },
  // ---- second review: nested loops with dependent bounds (R2-1)
  {
    name: 'nestedInnerBound',
    seeded: 'R2-1: a check in an inner loop that does not run for every outer index',
    src: contract(
      `function f() { for (int i = 0; i < tx.outputs.length; i++) { for (int j = 0; j < i; j++) {
        require(tx.outputs[i].value == 1000); } } }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(2000n), o(1000n), o(1000n)],
  },
  {
    name: 'nestedInnerFrom',
    seeded: 'R2-1: an inner loop starting at the outer counter',
    src: contract(
      `function f(int n) { for (int i = 0; i < n; i++) { for (int j = i; j < tx.outputs.length; j++) {
        require(tx.outputs[j].tokenCategory == 0x); } } require(tx.outputs.length <= 3); }`,
    ),
    fn: 'f',
    args: [1n],
    inputs: [S],
    outputs: [o(1000n), o(1000n)],
    absent: (f) => expect(f.outputs.some((p) => p.index.kind === 'loop')).toBe(false),
  },
  {
    name: 'nestedIndependent',
    src: contract(
      `function f(int n) { for (int i = 0; i < tx.outputs.length; i++) { for (int j = 0; j < n; j++) {
        require(tx.outputs[i].value == 1000); require(tx.outputs[0].tokenCategory == 0x); } } }`,
    ),
    fn: 'f',
    args: [1n],
    inputs: [S, tokenSource],
    outputs: [o(1000n), o(1000n)],
    variants: [{ args: [0n], inputs: [S, tokenSource], outputs: [o(5000n), o(1000n, bob, nft('aa'))] }],
  },
  // ---- second review: casts (R2-2, R2-3)
  {
    name: 'castBool',
    seeded: 'R2-2: bool() of a field read as the field',
    src: contract('function f() { require(bool(tx.outputs[0].tokenAmount) == true); }'),
    fn: 'f',
    inputs: [{ self: true, token: ft(10n) }],
    outputs: [o(1000n, bob, ft(5n))],
  },
  {
    name: 'castInt',
    seeded: 'R2-2: int() of a commitment read as the commitment',
    src: contract(
      'function f() { require(int(tx.outputs[0].nftCommitment) == 5); require(int(bool(tx.outputs[1].value)) == 1); }',
    ),
    fn: 'f',
    inputs: [selfToken('')],
    outputs: [o(1000n, bob, nft('05')), o(2000n)],
  },
  {
    name: 'castCopy',
    seeded: 'R2-3: copiedFromInput through a many-to-one cast',
    src: contract(
      `function f() { require(int(tx.outputs[0].nftCommitment) == int(tx.inputs[0].nftCommitment));
        require(tx.outputs[1].nftCommitment == bytes(int(tx.inputs[0].nftCommitment))); }`,
    ),
    fn: 'f',
    inputs: [selfToken('05')],
    outputs: [o(1000n, bob, nft('05', 'mutable')), o(1000n, bob, nft('05'))],
  },
  {
    name: 'castsAll',
    src: contract(
      `function f() {
        require(bytes(tx.outputs[0].value) == 0xe803);
        require(toPaddedBytes(tx.outputs[1].value, 8) == 0xd007000000000000);
        require(int(tx.outputs[2].nftCommitment.split(1)[0]) == 7);
        require(unsafe_bytes2(tx.outputs[2].nftCommitment).length == 2);
        require(bytes(tx.outputs[3].tokenAmount).length == 1);
        require(bool(tx.outputs[1].value) == true);
        require(bool(tx.outputs[0].value) != false);
        require(unsafe_int(tx.outputs[3].nftCommitment) == 5);
      }`,
    ),
    fn: 'f',
    inputs: [selfToken('', 'minting', 50n)],
    outputs: [o(1000n), o(2000n), o(1000n, bob, nft('0701', 'mutable')), o(1000n, bob, { ...nft('05'), amount: 50n })],
  },
  // ---- second review: one output under two index expressions
  {
    name: 'dupRows',
    src: contract(
      `function f() { require(this.activeInputIndex == 0); require(tx.outputs[0].value == 1000);
        require(tx.outputs[this.activeInputIndex].lockingBytecode == tx.inputs[0].lockingBytecode);
        require(tx.outputs[this.activeInputIndex + 1].value == 1000);
        require(tx.outputs[1 + this.activeInputIndex].tokenCategory == 0x); }`,
    ),
    fn: 'f',
    inputs: [S, tokenSource],
    outputs: [o(1000n, 'self'), o(1000n), o(1000n)],
    absent: (f) => expect(f.outputs.map((p) => p.label)).toEqual(['0', '1']),
  },
  {
    name: 'activeAndFixed',
    src: contract(
      `function f() { require(tx.outputs[this.activeInputIndex].value == 1000);
        require(tx.outputs[0].tokenCategory == 0x); }`,
    ),
    fn: 'f',
    inputs: [S, tokenSource],
    outputs: [o(1000n), o(1000n)],
    variants: [{ inputs: [tokenSource, S], outputs: [o(1000n), o(1000n)] }],
  },
  // ---- second review: a large count bound (R2-4)
  {
    name: 'largeBound',
    src: contract('function f() { require(tx.outputs.length <= 150000); require(tx.outputs[1].value == 1000); }'),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n), o(1000n)],
  },
  // ---- claim kinds not covered above
  {
    name: 'timeCheck',
    src: contract('function f() { require(tx.time >= 100); require(tx.outputs[0].value == 1000); }'),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n)],
    locktime: 200,
  },
  {
    name: 'activeOneOf',
    src: contract(
      `function f() { require(this.activeInputIndex == 0 || this.activeInputIndex == 1);
        require(tx.outputs[this.activeInputIndex].value == 1000); }`,
    ),
    fn: 'f',
    inputs: [S, { from: mallory }],
    outputs: [o(1000n), o(2000n)],
    variants: [{ inputs: [{ from: mallory }, S], outputs: [o(2000n), o(1000n)] }],
  },
  {
    name: 'argumentIndex',
    src: contract('function f(int n) { require(tx.outputs[n].value == 1000); require(tx.outputs[n + 1].value >= 2000); }'),
    fn: 'f',
    args: [1n],
    inputs: [S],
    outputs: [o(5000n), o(1000n), o(2000n)],
  },
  {
    name: 'offsetLoops',
    src: contract(
      `function f() { for (int i = 0; i < tx.outputs.length - 1; i++) { require(tx.outputs[i + 1].value == 1000); }
        for (int k = 1; k < tx.outputs.length; k++) { require(tx.outputs[k - 1].tokenCategory == 0x); }
        require(tx.outputs.length <= 3); }`,
    ),
    fn: 'f',
    inputs: [S, tokenSource],
    outputs: [o(1000n), o(1000n), o(1000n, bob, nft('aa'))],
  },
  {
    name: 'loopInequality',
    src: contract(
      `function f() { for (int i = 0; i < tx.outputs.length; i++) {
        require(tx.outputs[i].value >= 1000 && tx.outputs[i].value < 5000);
        require(tx.outputs[i].nftCommitment.length <= 2); } }`,
    ),
    fn: 'f',
    inputs: [S, tokenSource],
    outputs: [o(1000n), o(2000n, bob, nft('aa'))],
  },
  // ---- third review: shapes the mutation run showed untested
  {
    name: 'conditionalTimeAndSignature',
    seeded: 'M22: conditions of time and signature checks',
    src: contract(
      `function f(sig s, bool b) { if (b) { require(tx.time >= 100); require(checkSig(s, owner)); }
        require(tx.outputs[0].value == 1000); }`,
      'pubkey owner',
    ),
    fn: 'f',
    ctor: [alice.pub],
    args: [alice.template, true],
    inputs: [S],
    outputs: [o(1000n)],
    locktime: 200,
    variants: [{ args: [bob.template, false], inputs: [S], outputs: [o(1000n)], locktime: 0 }],
  },
  {
    name: 'signatures',
    src: contract(
      `function f(sig s1, sig s2, sig s3, pubkey pk, datasig ds, bytes msg) {
        require(hash160(pk) == pkh); require(checkSig(s1, pk));
        require(checkMultiSig([s2, s3], [owner, ownerB, pk]));
        require(checkDataSig(ds, msg, owner)); }`,
      'pubkey owner, pubkey ownerB, bytes20 pkh',
    ),
    fn: 'f',
    ctor: [alice.pub, bob.pub, mallory.pkh],
    args: [mallory.template, alice.ecdsa, mallory.ecdsa, mallory.pub, dataSignature(alice, '0102'), hexToBin('0102')],
    inputs: [S],
    outputs: [o(1000n)],
  },
  {
    name: 'oneOfEveryAlternative',
    seeded: 'M24: one-of with an alternative dropped',
    src: contract(
      `function f() { require(tx.outputs[0].lockingBytecode == new LockingBytecodeP2PKH(a) ||
        tx.outputs[0].lockingBytecode == new LockingBytecodeP2PKH(b) ||
        tx.outputs[0].lockingBytecode == new LockingBytecodeP2PKH(c)); }`,
      'bytes20 a, bytes20 b, bytes20 c',
    ),
    fn: 'f',
    ctor: [alice.pkh, bob.pkh, mallory.pkh],
    inputs: [S],
    outputs: [o(1000n, alice)],
    variants: [
      { inputs: [S], outputs: [o(1000n, bob)] },
      { inputs: [S], outputs: [o(1000n, mallory)] },
    ],
  },
  {
    name: 'countBoundaries',
    seeded: 'M25: a strict count bound read as non-strict',
    src: contract(
      `function f() { require(tx.outputs.length < 3); require(tx.inputs.length < 3);
        require(tx.outputs[0].value == 1000); }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n)],
    boundaries: true,
  },
  {
    name: 'conditionalRelation',
    seeded: 'M27: a relation under a condition',
    src: contract(
      `function f(bool b) { if (b) { require(tx.outputs[0].value + tx.outputs[1].value == tx.inputs[0].value - 1000); }
        require(tx.outputs.length == 2); }`,
    ),
    fn: 'f',
    args: [true],
    inputs: [S],
    outputs: [o(50000n), o(49000n)],
    variants: [{ args: [false], inputs: [S], outputs: [o(1000n), o(1000n)] }],
  },
  {
    name: 'negatedInequality',
    seeded: 'M30: the negation of < at its boundary',
    src: contract('function f() { require(!(tx.outputs[0].value < 5000)); require(!(tx.outputs[1].value <= 2000)); }'),
    fn: 'f',
    inputs: [S],
    outputs: [o(5000n), o(2001n)],
    variants: [{ inputs: [S], outputs: [o(6000n), o(3000n)] }],
  },
  {
    name: 'activeLowerBound',
    seeded: 'M36: a lower bound on the active input index read as a pin',
    src: contract('function f() { require(this.activeInputIndex >= 0); require(tx.outputs[0].value == 1000); }'),
    fn: 'f',
    inputs: [S, { from: mallory }],
    outputs: [o(1000n)],
    variants: [{ inputs: [{ from: mallory }, S], outputs: [o(1000n)] }],
  },
  {
    name: 'inputExclusions',
    seeded: 'M43: exclusions on input fields beyond value and tokens',
    src: contract(
      `function f() { require(tx.inputs[1].lockingBytecode != tx.inputs[0].lockingBytecode);
        require(tx.inputs[1].outpointIndex != 1000); require(tx.inputs[1].sequenceNumber != 5);
        require(tx.inputs[1].outpointTransactionHash != tx.inputs[0].outpointTransactionHash);
        require(tx.inputs[0].sequenceNumber == 7); }`,
    ),
    fn: 'f',
    inputs: [{ self: true, sequence: 7 }, { from: mallory }],
    outputs: [o(1000n)],
  },
  {
    name: 'conditionalKinds',
    scan: true,
    src: contract(
      `function f(bool b, bytes4 tag) {
        if (b) {
          require(tx.outputs[0].value >= 1000);
          require(tx.outputs[1].tokenCategory != 0x);
          require(tx.outputs[0].lockingBytecode == new LockingBytecodeP2PKH(a) ||
            tx.outputs[0].lockingBytecode == new LockingBytecodeP2PKH(c));
          require(tx.outputs[1].value == tx.inputs[0].value - 90000);
        }
        require(tx.outputs[2].nftCommitment.split(4)[0] == tag); }`,
      'bytes20 a, bytes20 c',
    ),
    fn: 'f',
    ctor: [alice.pkh, bob.pkh],
    args: [true, hexToBin('01020304')],
    inputs: [S, tokenSource],
    outputs: [o(1000n, alice), o(10000n, bob, nft('aa')), o(1000n, bob, nft('0102030405'))],
    variants: [
      {
        args: [false, hexToBin('01020304')],
        inputs: [S, tokenSource],
        outputs: [o(1000n), o(1000n), o(1000n, bob, nft('01020304'))],
      },
      {
        args: [true, hexToBin('0a0b0c0d')],
        inputs: [S, tokenSource],
        outputs: [o(2000n, bob), o(10000n, bob, nft('bb', 'mutable')), o(1000n, bob, nft('0a0b0c0d'))],
      },
    ],
  },
  {
    name: 'loopCopies',
    scan: true,
    src: contract(
      `function f() { for (int i = 0; i < tx.outputs.length; i++) {
        require(tx.outputs[i].lockingBytecode == tx.inputs[i].lockingBytecode);
        require(tx.outputs[i].value == tx.inputs[i].value - 1000 * (i + 1)); } }`,
    ),
    fn: 'f',
    inputs: [S, { from: bob, sats: 50000n }],
    outputs: [o(99000n, 'self'), o(48000n, bob)],
  },
  {
    name: 'loopFixedExpression',
    src: contract(
      `function f(int n) { for (int i = 0; i < n; i++) { require(tx.outputs[0].value == tx.inputs[0].value - 1000);
        require(tx.outputs[1].tokenCategory == tx.inputs[0].tokenCategory); } require(n >= 0); }`,
    ),
    fn: 'f',
    args: [2n],
    inputs: [S, { from: alice }],
    outputs: [o(99000n), o(1000n)],
    variants: [{ args: [0n], inputs: [S, { from: alice }], outputs: [o(5000n), o(1000n)] }],
  },
  {
    name: 'loopScopes',
    scan: true,
    seeded: 'R2-1, M14, M19, M20: loop scopes',
    src: contract(
      `function f(int n) {
        for (int i = 0; i < tx.outputs.length; i++) { for (int j = 0; j < i; j++) {
          require(tx.outputs[0].tokenCategory == 0x); } }
        for (int k = 0; k < n; k++) { require(tx.outputs[1].value != k); }
        int total = 0; for (int m = 0; m < 2; m = m + 1) { total = total + m; }
        int w = 0; while (w < tx.inputs.length) { require(tx.outputs[w].value >= 546); w = w + 1; }
        int acc = 0; for (int q = 0; q < n; q++) { acc = acc + q; require(tx.outputs[0].value > acc); }
        require(total == 1); }`,
    ),
    fn: 'f',
    args: [2n],
    inputs: [S, tokenSource],
    outputs: [o(1000n), o(5000n), o(1000n)],
    variants: [{ args: [0n], inputs: [S], outputs: [o(1000n)] }],
    absent: (f) => expect(f.notAnalysed.length).toBeGreaterThan(0),
  },
  // ---- third review: this.age (OP_CHECKSEQUENCEVERIFY)
  {
    name: 'ageBlocks',
    src: contract('function f() { require(this.age >= 10); require(tx.outputs[0].value == 1000); }'),
    fn: 'f',
    inputs: [{ self: true, sequence: 10 }],
    outputs: [o(1000n)],
    variants: [{ inputs: [{ self: true, sequence: 400 }], outputs: [o(1000n)] }],
  },
  {
    name: 'ageTime',
    src: contract('function f() { require(this.age >= 4194314); require(tx.outputs[0].value == 1000); }'),
    fn: 'f',
    inputs: [{ self: true, sequence: 4194314 }],
    outputs: [o(1000n)],
  },
  {
    name: 'ageMasked',
    seeded: 'R3-1: only the low 16 bits of the operand are compared',
    src: contract('function f() { require(this.age >= 65541); require(tx.outputs[0].value == 1000); }'),
    fn: 'f',
    inputs: [{ self: true, sequence: 5 }],
    outputs: [o(1000n)],
    absent: (f) =>
      expect(f.timeChecks[0].sequenceLock).toEqual({ kind: 'relative', type: 'blocks', minimum: 5, operandValid: false }),
  },
  {
    name: 'ageDisabled',
    seeded: 'R3-1: bit 31 of the operand disables the check',
    src: contract('function f() { require(this.age >= 2147483648); require(tx.outputs[0].value == 1000); }'),
    fn: 'f',
    inputs: [S],
    outputs: [o(1000n)],
    absent: (f) => expect(f.timeChecks[0].sequenceLock).toEqual({ kind: 'disabled' }),
  },
  {
    name: 'ageArgument',
    seeded: 'R3-1: an operand the spender chooses',
    src: contract('function f(int m) { require(this.age >= m); require(m >= 1000); require(tx.outputs[0].value == 1000); }'),
    fn: 'f',
    args: [2147484648n],
    inputs: [{ self: true, sequence: 0 }],
    outputs: [o(1000n)],
    absent: (f) => expect(f.timeChecks[0].sequenceLock?.kind).toEqual('notCovered'),
  },
  {
    name: 'intOfBool',
    src: contract('function f(bool x) { require(tx.outputs[0].tokenAmount == int(x) + 1); }'),
    fn: 'f',
    args: [true],
    inputs: [{ self: true, token: ft(2n) }],
    outputs: [o(1000n, bob, ft(2n))],
    variants: [{ args: [false], inputs: [{ self: true, token: ft(1n) }], outputs: [o(1000n, bob, ft(1n))] }],
  },
  {
    name: 'crossFieldCopies',
    seeded: 'M28: copiedFromInput for another field of an input',
    src: contract(
      `function f() { require(tx.outputs[0].value == tx.inputs[1].value);
        require(tx.outputs[1].nftCommitment == tx.inputs[1].lockingBytecode);
        require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode); }`,
    ),
    fn: 'f',
    inputs: [S, { from: alice, sats: 50000n }, tokenSource],
    outputs: [o(50000n, 'self'), o(1000n, bob, nft(`76a914${Buffer.from(alice.pkh).toString('hex')}88ac`))],
  },
  // ---- fourth review: the budget running out inside a helper (R4-1)
  {
    name: 'helperTreeValue',
    seeded: 'R4-1: a helper tree whose value is checked',
    scan: true,
    src: `${helperTree(3)}\ncontract T() { function f(int a) { require(tx.outputs[0].value == h1(a)); } }`,
    fn: 'f',
    args: [1000n],
    inputs: [S],
    outputs: [o(1002n)],
    variants: [{ args: [2000n], inputs: [S], outputs: [o(2002n)] }],
    absent: (f) => expect(f.budgetExceeded).toBe(false),
  },
  {
    name: 'helperTreeCondition',
    seeded: 'R4-1: a helper tree in a branch condition',
    scan: true,
    src: `${helperTree(3).replace(/h(\d+)/g, 'v$1')}\ncontract T() { function f(int a) {
      if (v1(a) > 1000) { require(tx.outputs[0].tokenCategory == 0x); } else { require(tx.outputs[0].value == 1000); } } }`,
    fn: 'f',
    args: [1000n],
    inputs: [S, tokenSource],
    outputs: [o(1000n)],
    variants: [{ args: [2000n], inputs: [S, tokenSource], outputs: [o(5000n)] }],
  },
  // ---- fourth review: mutants that survived
  {
    name: 'twoFieldsOnePosition',
    seeded: 'N10: two fields of one position told apart in conditions',
    src: contract(
      `function f() { if (tx.outputs[0].value > 5000) { require(tx.outputs[1].value == 1000); }
        if (tx.outputs[0].tokenAmount <= 5000) { require(tx.outputs[1].value == 1000); }
        require(tx.outputs[0].value != tx.outputs[0].tokenAmount); }`,
    ),
    fn: 'f',
    inputs: [{ self: true, token: ft(6000n) }],
    outputs: [o(7000n, bob, ft(6000n)), o(1000n)],
    variants: [
      { inputs: [{ self: true, token: ft(6000n) }], outputs: [o(1000n, bob, ft(6000n)), o(3000n)] },
      { inputs: [{ self: true, token: ft(10n) }], outputs: [o(1000n, bob, ft(10n)), o(1000n)] },
    ],
  },
  {
    name: 'conditionalActiveSet',
    seeded: 'N19: a one-of active input index under a condition',
    src: contract(
      `function f(bool b) { if (b) { require(this.activeInputIndex == 0 || this.activeInputIndex == 1); }
        require(tx.outputs[0].value == 1000); }`,
    ),
    fn: 'f',
    args: [true],
    inputs: [S, { from: mallory }, { from: bob }],
    outputs: [o(1000n)],
    variants: [{ args: [false], inputs: [{ from: mallory }, { from: bob }, S], outputs: [o(1000n)] }],
  },
  // ---- the sequence-lock matrix (a subset of the fourth review's)
  ...AGE_OPERANDS.map(([operand, value]): Spec => ({
    name: `age ${operand}`,
    src: contract(`function f() { require(this.age >= ${operand}); require(tx.outputs[0].value == 1000); }`),
    fn: 'f',
    inputs: [{ self: true, sequence: acceptedSequence(value) }],
    outputs: [o(1000n)],
    // bit 16 of a sequence number is not compared: a second accepted sequence number
    variants: [{ inputs: [{ self: true, sequence: acceptedSequence(value) + 0x10000 }], outputs: [o(1000n)] }],
  })),
  {
    name: 'ageConditional',
    src: contract(
      `function f(bool x) { if (x) { require(this.age >= 5); } else { require(this.age >= 4194309); }
        require(tx.outputs[0].value == 1000); }`,
    ),
    fn: 'f',
    args: [true],
    inputs: [{ self: true, sequence: 5 }],
    outputs: [o(1000n)],
    variants: [{ args: [false], inputs: [{ self: true, sequence: 4194309 }], outputs: [o(1000n)] }],
  },
  {
    name: 'ageTwoTypes',
    src: contract(
      'function f() { require(this.age >= 5); require(this.age >= 65543); require(tx.outputs[0].value == 1000); }',
    ),
    fn: 'f',
    inputs: [{ self: true, sequence: 7 }],
    outputs: [o(1000n)],
  },
  {
    name: 'timeLocks',
    src: contract(
      `function f(bool x) { if (x) { require(tx.time >= 600000000); } else { require(tx.time >= 500); }
        require(tx.outputs[0].value == 1000); }`,
    ),
    fn: 'f',
    args: [false],
    inputs: [S],
    outputs: [o(1000n)],
    locktime: 1000,
    variants: [{ args: [true], inputs: [S], outputs: [o(1000n)], locktime: 600000500 }],
  },
  // ---- fifth review: folding decided by the operation, and helpers in conditions (ported from its e5 and t5)
  {
    name: 'E1 integer division and modulo signs',
    scan: true,
    src: T5(`function f() {
  ${pick('(0 - 7) / 2 == 0 - 3', 0)}
  ${pick('(0 - 7) % 2 == 0 - 1', 1)}
  ${pick('7 / (0 - 2) == 0 - 3', 2)}
  ${pick('7 % (0 - 2) == 1', 3)}
  ${pick('-7 / 2 == -3 && -1 < 0 && 5 - 8 == -3', 4)}
  require(out[5].value == 1000 + (0 - 7) / 2 + (0 - 7) % 2);
}`),
    fn: 'f',
    inputs: [S],
    outputs: [...outs(5), o(996n)],
  },
  {
    name: 'E2 bytes folding',
    scan: true,
    src: T5(`function f() {
  ${pick('0x01 + 0x02 == 0x0102', 0)}
  ${pick('0x0001.split(1)[0] != 0x01', 1)}
  ${pick('0x0102.length == 2 && 0x.length == 0', 2)}
  bytes a, bytes b = 0x010203.split(1);
  ${pick('a == 0x01 && b == 0x0203', 3)}
  ${pick('0x010203.split(0)[0] == 0x && 0x010203.split(3)[1] == 0x', 4)}
  ${pick('0x010203.slice(1, 1) == 0x && 0x010203.slice(0, 3) == 0x010203 && 0x010203.slice(1, 2) == 0x02', 5)}
  ${pick('(0x01 + 0x0203).split(2)[1].length == 1', 6)}
  ${pick('0x0102 != 0x0103', 7)}
}`),
    fn: 'f',
    inputs: [S],
    outputs: outs(8),
  },
  {
    name: 'E3 logical and bool folding',
    scan: true,
    src: T5(`function f(int a, bool b) {
  ${pick('true || a > 5', 0)}
  if (false && a > 5) { require(out[1].value == 2000); } else { require(out[1].value == 1000); }
  ${pick('a > 5 || true', 2)}
  if (b && false) { require(out[3].value == 2000); } else { require(out[3].value == 1000); }
  bool t = !false;
  ${pick('t == true && true != false', 4)}
  if (true && a > 5) { require(out[5].value == 2000); } else { require(out[5].value == 1000); }
  if (false || b) { require(out[6].value == 2000); } else { require(out[6].value == 1000); }
}`),
    fn: 'f',
    args: [0n, false],
    inputs: [S],
    outputs: outs(7),
    variants: [{ args: [9n, true], inputs: [S], outputs: [...outs(5), o(2000n), o(2000n)] }],
  },
  {
    name: 'E4 constants, units, helper results, unrolled sums, joins',
    scan: true,
    src: T5(
      `function f() {
  ${pick('K == 21 && P.length == 2 && P == 0x0102', 0)}
  ${pick('1 hours == 3600 && 2 days == 172800', 1)}
  ${pick('five() == 5', 2)}
  int s = 0; for (int i = 0; i < 5; i++) { s = s + i; }
  ${pick('s == 10', 3)}
  int v = 1; if (OL > 100) { v = 1; }
  ${pick('v == 1', 4)}
  int w = 0; do { w = w + 2; } while (w < 5);
  ${pick('w == 6', 5)}
  ${pick('2147483648 * 4 == 8589934592', 6)}
}`,
      '',
      `int constant K = 3 * 7;\nbytes constant P = 0x01 + 0x02;
function five() returns (int) { int r = 2; r = r + 3; return r; }`,
    ),
    fn: 'f',
    inputs: [S],
    outputs: outs(7),
  },
  {
    name: 'E7 unreachable checks',
    scan: true,
    src: T5(`function f(int a) {
  for (int j = 5; j < 5; j++) { require(out[0].value == 1); }
  if (a > 1) { if (a <= 1) { require(out[0].value == 2); } }
  if (a > 1 && false) { require(out[0].value == 3); }
  int z = 4; z = z - 4; if (z != 0) { require(out[0].value == 4); } else { require(out[1].value == 2000); }
  while (z > 0) { require(out[0].value == 5); z = z - 1; }
  require(out[0].value == 1000);
}`),
    fn: 'f',
    args: [5n],
    inputs: [S],
    outputs: [o(1000n), o(2000n)],
    variants: [{ args: [0n], inputs: [S], outputs: [o(1000n), o(2000n)] }],
  },
  {
    name: 'T1 helper in an else-if chain',
    seeded: 'R4-1f: a condition folded past the budget makes another branch unreachable',
    scan: true,
    src: T5(
      `function f(int a) {
  if (a == 1) { require(out[1].value == 1000); }
  else if (big(0)) { require(out[1].value == 2000); }
  else if (big(2)) { require(out[1].value == 3000); }
  else { require(out[1].value == 4000); }
  require(out[2].tokenCategory == 0x);
}`,
      '',
      H5,
    ),
    fn: 'f',
    args: [0n],
    inputs: [S, MF],
    outputs: [o(1000n), o(4000n), o(1000n)],
    variants: [
      { args: [0n], inputs: [S, MF], outputs: [o(6000n), o(2000n), o(1000n)] },
      { args: [0n], inputs: [S, MF], outputs: [o(600n), o(3000n), o(6000n)] },
      { args: [1n], inputs: [S, MF], outputs: [o(600n), o(1000n), o(6000n)] },
    ],
  },
  {
    name: 'T2 helper in loop conditions',
    seeded: 'R4-1e: a helper in a negated loop condition cut by the budget',
    scan: true,
    src: T5(
      `function f() {
  int i = 0;
  while (!done(i)) { require(out[i].value == 1000); i = i + 1; }
  int j = 0;
  do { require(out[j].tokenCategory == 0x); j = j + 1; } while (!done(j));
  for (int k = 0; k < cnt(); k++) { require(out[k].tokenAmount == 0); }
  require(OL >= 3);
}`,
      '',
      H5,
    ),
    fn: 'f',
    inputs: [S, MF],
    outputs: [o(1000n), o(1000n), o(700n)],
  },
  {
    name: 'T3 helper in an index, a count, an argument',
    scan: true,
    src: T5(
      `function f(int a) {
  require(out[idx(1)].value == 2000);
  require(OL == cnt());
  require(out[idx(idx(a))].tokenCategory == 0x);
  chk(idx(0), 1000 + cnt() - 3);
  require(out[deep1(1)].value == 3000);
  if (OL > cnt() - 1) { require(out[cnt() - 1].tokenAmount == 0); }
}`,
      '',
      H5,
    ),
    fn: 'f',
    args: [0n],
    inputs: [S, MF],
    outputs: [o(1000n), o(2000n), o(3000n)],
    variants: [{ args: [1n], inputs: [S, MF], outputs: [o(1000n), o(2000n), o(3000n)] }],
    exempt: [['out[2].tokenAmount', 'the function requires 3 outputs, so the condition 3 > 2 always holds']],
  },
  {
    name: 'T4 helper cut inside loop bodies',
    scan: true,
    src: T5(
      `function f(int n) {
  for (int i = 0; i < 3; i++) { chk(i, 1000 + idx(i)); }
  for (int j = 0; j < OL; j++) { require(out[idx(j)].tokenCategory == 0x);
    if (big(j)) { require(out[j].lockingBytecode == in[AI].lockingBytecode); } }
  require(n >= 0);
}`,
      '',
      H5,
    ),
    fn: 'f',
    args: [0n],
    inputs: [S, MF],
    outputs: [o(1000n), o(1001n), o(1002n)],
    variants: [{ args: [0n], inputs: [S, MF], outputs: [o(1000n), o(1001n), o(1002n), o(6000n, 'self')] }],
  },
  {
    name: 'T5 recursion and a deep chain',
    seeded: 'X16: a recursive helper used in a check',
    scan: true,
    src: T5(
      `function f(int n) {
  require(out[0].value == down(n) + 1000);
  require(out[deep1(0)].value == 2000);
  require(n >= 0); require(n <= 3);
}`,
      '',
      `${H5}\nfunction down(int v) returns (int) { int r = 0; if (v > 0) { r = down(v - 1); } return r; }`,
    ),
    fn: 'f',
    args: [0n],
    inputs: [S, MF],
    outputs: [o(1000n), o(2000n)],
    variants: [{ args: [2n], inputs: [S, MF], outputs: [o(1000n), o(2000n)] }],
  },
  {
    // a `for` init that runs out of budget, then a constant false condition: the body must still be accounted for
    name: 'W5 for-loops whose condition does not involve the loop variable',
    scan: true,
    src: T5(
      `function f(int a) {
  int n = 0;
  int w = burn(a);
  for (int i = 0; n > 5; i++) { require(out[0].value == 1); }
  for (int i = burn(0); n > 5; i++) { require(out[0].value == 2); }
  for (int i = 0; n < 1; i++) { n = n + 1; require(out[1].value == 1000); }
  int m = 3;
  for (int q = burn(1); m > 5; q++) { require(out[0].value == 3); }
  require(out[0].value == 1000 + w - a);
}`,
      '',
      'function burn(int k) returns (int) { int r = k; r = r + 1; r = r + 1; r = r + 1; r = r - 3; return r; }',
    ),
    fn: 'f',
    args: [1n],
    inputs: [S, MF],
    outputs: [o(1000n), o(1000n)],
  },
];
