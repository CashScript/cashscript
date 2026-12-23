import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type AuthenticationProgramStateBch2026,
  bigIntToVmNumber,
  binToHex,
  createVirtualMachineBch2026,
  encodeDataPush,
  flattenBinArray,
  hexToBin,
  ripemd160,
  secp256k1,
  sha256,
  vmNumberToBigInt,
} from '@bitauth/libauth';
import { type ArtifactPureFunction, bytecodeToScript, decodeInt, Op } from '@cashscript/utils';
import { describe, expect, it } from 'vitest';
import { stripArtifact } from '../src/artifact/Artifact.js';
import {
  compileFile,
  compilePureLibraryFile,
  compilePureLibraryString,
  compileString,
  MissingContractError,
  ParseError,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const vm = createVirtualMachineBch2026(true);

const CLEAN_STACK_ERRORS =
  /completed evaluation with an unexpected number of items on the stack|Unsuccessful evaluation: completed with a non-truthy value on top of the stack/;

interface PureExecResult {
  ok: boolean;
  stack: Uint8Array[];
  error?: string;
  /** Last failing VM state (before clean-stack check) when `ok === false`. */
  failedState?: AuthenticationProgramStateBch2026;
  states: AuthenticationProgramStateBch2026[];
}

/**
 * Executes a compiled pure function's self-contained hex bytecode on the live BCH-2026 VM.
 *
 * Stack argument convention:
 *   - `args[0]` is pushed first (deepest on stack, index 0 in `state.stack`)
 *   - `args[N - 1]` is pushed last (top of stack, index N - 1 in `state.stack`)
 * Stack return convention:
 *   - `stack[0]` is `returns[0]` (deepest)
 *   - `stack[M - 1]` is `returns[M - 1]` (top of stack)
 */
function executePureBytecode(bytecodeHex: string, args: Uint8Array[] = []): PureExecResult {
  const unlockingBytecode = flattenBinArray(args.map((arg) => encodeDataPush(arg)));
  const lockingBytecode = hexToBin(bytecodeHex);

  const states = vm.debug({
    inputIndex: 0,
    sourceOutputs: [{ lockingBytecode, valueSatoshis: 10_000n }],
    transaction: {
      version: 2,
      locktime: 0,
      inputs: [
        {
          outpointIndex: 0,
          outpointTransactionHash: new Uint8Array(32),
          sequenceNumber: 0xffffffff,
          unlockingBytecode,
        },
      ],
      outputs: [{ lockingBytecode: Uint8Array.of(0x6a), valueSatoshis: 0n }],
    },
  });

  const failedState = states.find((state) => state.error !== undefined && !CLEAN_STACK_ERRORS.test(state.error));
  if (failedState) {
    return { ok: false, stack: failedState.stack, error: failedState.error, failedState, states };
  }

  const lastState = states.at(-1)!;
  return { ok: true, stack: lastState.stack, states };
}

function getPureFn(pureFunctions: readonly ArtifactPureFunction[] | undefined, name: string): ArtifactPureFunction {
  const fn = pureFunctions?.find((entry) => entry.name === name);
  if (!fn) {
    throw new Error(`Expected pure function '${name}' to be exported`);
  }
  return fn;
}

const intArg = (n: bigint): Uint8Array => bigIntToVmNumber(n);
const boolArg = (b: boolean): Uint8Array => (b ? Uint8Array.of(1) : new Uint8Array());
const strArg = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('Pure function compilation (#546)', () => {
  describe('Context-free pure functions & live BCH-2026 VM execution', () => {
    it('omits pureFunctions by default and when exportPureFunctions is false', () => {
      const source = `
        function add(int a, int b) returns (int) {
          return a + b;
        }

        contract C() {
          function f(int x) {
            require(add(x, 1) > 0);
          }
        }
      `;

      const defaultArtifact = compileString(source);
      expect(defaultArtifact.pureFunctions).toBeUndefined();
      expect('pureFunctions' in defaultArtifact).toBe(false);
      expect(defaultArtifact.compiler.options?.exportPureFunctions).toBeUndefined();

      const disabledArtifact = compileString(source, { exportPureFunctions: false });
      expect(disabledArtifact.pureFunctions).toBeUndefined();
      expect('pureFunctions' in disabledArtifact).toBe(false);
      expect(disabledArtifact.compiler.options?.exportPureFunctions).toBeUndefined();

      const exportedArtifact = compileString(source, { exportPureFunctions: true });
      expect(exportedArtifact.pureFunctions).toHaveLength(1);
      expect(exportedArtifact.compiler.options?.exportPureFunctions).toBe(true);
    });

    it('verifies exact stack argument order, OP_DIV/OP_MOD semantics, conditionals, and loops live on BCH-2026 VM', () => {
      const source = `
        // Non-commutative 3-arg function verifies exact stack argument ordering (a deepest, c on top)
        function subDivMod(int a, int b, int c) returns (int, int) {
          int diff = a - b;
          return diff / c, diff % c;
        }

        function sumUpTo(int n) returns (int) {
          int acc = 0;
          int i = 1;
          while (i <= n) {
            acc = acc + i;
            i = i + 1;
          }
          return acc;
        }

        function factFor(int n) returns (int) {
          int acc = 1;
          for (int i = 2; i <= n; i = i + 1) {
            acc = acc * i;
          }
          return acc;
        }

        function clampDoWhile(int start, int limit) returns (int) {
          int cur = start;
          do {
            cur = cur + 3;
          } while (cur < limit);
          if (cur > 100) {
            cur = 100;
          } else {
            cur = cur + 1;
          }
          return cur;
        }

        contract Dummy() {
          function spend() {
            require(true);
          }
        }
      `;

      const artifact = compileString(source, { exportPureFunctions: 'all' });
      const subDivMod = getPureFn(artifact.pureFunctions, 'subDivMod');
      expect(subDivMod.inputs).toEqual([
        { name: 'a', type: 'int' },
        { name: 'b', type: 'int' },
        { name: 'c', type: 'int' },
      ]);
      expect(subDivMod.returns).toEqual([{ type: 'int' }, { type: 'int' }]);

      // (10 - 17) = -7; -7 / 2 = -3 (truncation toward zero), -7 % 2 = -1
      const r1 = executePureBytecode(subDivMod.bytecode, [intArg(10n), intArg(17n), intArg(2n)]);
      expect(r1.ok).toBe(true);
      expect(r1.stack).toHaveLength(2);
      expect(vmNumberToBigInt(r1.stack[0])).toBe(-3n);
      expect(vmNumberToBigInt(r1.stack[1])).toBe(-1n);

      // (20 - 3) = 17; 17 / 5 = 3, 17 % 5 = 2
      const r2 = executePureBytecode(subDivMod.bytecode, [intArg(20n), intArg(3n), intArg(5n)]);
      expect(r2.ok).toBe(true);
      expect(vmNumberToBigInt(r2.stack[0])).toBe(3n);
      expect(vmNumberToBigInt(r2.stack[1])).toBe(2n);

      const sumUpTo = getPureFn(artifact.pureFunctions, 'sumUpTo');
      const rSum = executePureBytecode(sumUpTo.bytecode, [intArg(10n)]);
      expect(rSum.ok).toBe(true);
      expect(vmNumberToBigInt(rSum.stack[0])).toBe(55n);

      const factFor = getPureFn(artifact.pureFunctions, 'factFor');
      const rFact = executePureBytecode(factFor.bytecode, [intArg(6n)]);
      expect(rFact.ok).toBe(true);
      expect(vmNumberToBigInt(rFact.stack[0])).toBe(720n);

      const clamp = getPureFn(artifact.pureFunctions, 'clampDoWhile');
      const rClamp = executePureBytecode(clamp.bytecode, [intArg(1n), intArg(10n)]);
      expect(rClamp.ok).toBe(true);
      expect(vmNumberToBigInt(rClamp.stack[0])).toBe(11n);
    });

    it('supports direct and mutual recursion in pure functions', () => {
      const source = `
        function fib(int n) returns (int) {
          int res = n;
          if (n > 1) {
            res = fib(n - 1) + fib(n - 2);
          }
          return res;
        }

        function isEven(int n) returns (bool) {
          bool res = true;
          if (n > 0) {
            res = isOdd(n - 1);
          }
          return res;
        }

        function isOdd(int n) returns (bool) {
          bool res = false;
          if (n > 0) {
            res = isEven(n - 1);
          }
          return res;
        }

        contract C() {
          function f() {
            require(true);
          }
        }
      `;

      const artifact = compileString(source, { exportPureFunctions: 'all' });

      const fib = getPureFn(artifact.pureFunctions, 'fib');
      const rFib = executePureBytecode(fib.bytecode, [intArg(5n)]);
      expect(rFib.ok, rFib.error).toBe(true);
      expect(vmNumberToBigInt(rFib.stack[0])).toBe(5n);

      const isEven = getPureFn(artifact.pureFunctions, 'isEven');
      const rEven6 = executePureBytecode(isEven.bytecode, [intArg(6n)]);
      expect(rEven6.ok).toBe(true);
      expect(decodeInt(rEven6.stack[0])).toBe(1n);

      const rEven5 = executePureBytecode(isEven.bytecode, [intArg(5n)]);
      expect(rEven5.ok).toBe(true);
      expect(rEven5.stack[0]).toEqual(new Uint8Array());
    });

    it('executes crypto hashes (sha256, hash256, hash160, ripemd160) and checkDataSig live on BCH-2026 VM', () => {
      const source = `
        function hashAll(bytes msg) returns (bytes32, bytes32, bytes20, bytes20) {
          return sha256(msg), hash256(msg), hash160(msg), ripemd160(msg);
        }

        function verifyOracle(datasig s, bytes msg, pubkey pk) returns (bool) {
          return checkDataSig(s, msg, pk);
        }

        contract C() {
          function f() {
            require(true);
          }
        }
      `;

      const artifact = compileString(source, { exportPureFunctions: 'all' });
      const msg = strArg('cashscript-pure-vm');

      const hashAll = getPureFn(artifact.pureFunctions, 'hashAll');
      const rHash = executePureBytecode(hashAll.bytecode, [msg]);
      expect(rHash.ok).toBe(true);
      expect(rHash.stack).toHaveLength(4);
      expect(rHash.stack[0]).toEqual(sha256.hash(msg));
      expect(rHash.stack[1]).toEqual(sha256.hash(sha256.hash(msg)));
      expect(rHash.stack[2]).toEqual(ripemd160.hash(sha256.hash(msg)));
      expect(rHash.stack[3]).toEqual(ripemd160.hash(msg));

      const privKey = new Uint8Array(32).fill(0x42);
      const pubKey = secp256k1.derivePublicKeyCompressed(privKey);
      if (typeof pubKey === 'string') throw new Error(pubKey);
      const msgHash = sha256.hash(msg);
      const sig = secp256k1.signMessageHashSchnorr(privKey, msgHash);
      if (typeof sig === 'string') throw new Error(sig);

      const verifyOracle = getPureFn(artifact.pureFunctions, 'verifyOracle');
      const rValid = executePureBytecode(verifyOracle.bytecode, [sig, msg, pubKey]);
      expect(rValid.ok).toBe(true);
      expect(rValid.stack[0]).toEqual(Uint8Array.of(1));

      // Empty signature returns false cleanly (BCH NULLFAIL rejects non-empty invalid signatures)
      const rEmptySig = executePureBytecode(verifyOracle.bytecode, [new Uint8Array(), msg, pubKey]);
      expect(rEmptySig.ok).toBe(true);
      expect(rEmptySig.stack[0]).toEqual(new Uint8Array());

      // Non-empty signature over tampered message triggers BCH NULLFAIL error
      const rTampered = executePureBytecode(verifyOracle.bytecode, [sig, strArg('tampered'), pubKey]);
      expect(rTampered.ok).toBe(false);
    });

    it('handles void return, falsy returns (0, false, ""), console.log, transitive A -> B -> globalConst, and frame-local requires', () => {
      const source = `
        int constant MIN_AMOUNT = 100;

        function checkMin(int x) returns (int) {
          require(x >= MIN_AMOUNT, "below minimum");
          return x - MIN_AMOUNT;
        }

        function process(int x) returns (int) {
          console.log("processing", x, MIN_AMOUNT);
          int adjusted = checkMin(x);
          require(adjusted <= 500, "above maximum");
          return adjusted;
        }

        function assertPositive(int x) {
          require(x > 0, "must be positive");
        }

        function returnFalsy(bool pickEmpty) returns (int, bool, string) {
          string s = "";
          if (!pickEmpty) {
            s = "";
          }
          return 0, false, s;
        }

        // Unreachable from contract — exported under 'all', omitted under true / 'used'
        function unreachableHelper(int a) returns (int) {
          return a * 7 + MIN_AMOUNT;
        }

        contract C() {
          function spend() {
            require(true);
          }
        }
      `;

      const artifact = compileString(source, { exportPureFunctions: 'all' });

      // Contract bytecode itself does NOT contain unreachableHelper (DCE still runs on contract!)
      expect(artifact.bytecode).toBe('OP_1');

      // All 5 pure global functions are exported (and global constant MIN_AMOUNT is NOT exported as a standalone pure function)
      const exportedNames = artifact.pureFunctions!.map((fn) => fn.name);
      expect(exportedNames).toEqual(['checkMin', 'process', 'assertPositive', 'returnFalsy', 'unreachableHelper']);

      // Transitive A -> B -> globalConst success
      const processFn = getPureFn(artifact.pureFunctions, 'process');
      const rOk = executePureBytecode(processFn.bytecode, [intArg(250n)]);
      expect(rOk.ok).toBe(true);
      expect(vmNumberToBigInt(rOk.stack[0])).toBe(150n);

      // Frame-local requires: only frames with requires (checkMin and process, NOT MIN_AMOUNT) are emitted
      expect(processFn.frames).toHaveLength(2);
      const checkMinFrame = processFn.frames!.find((f) => f.name === 'checkMin')!;
      const processFrame = processFn.frames!.find((f) => f.name === 'process')!;
      expect(checkMinFrame.requires).toHaveLength(1);
      expect(checkMinFrame.requires[0].message).toBe('below minimum');
      expect(processFrame.requires).toHaveLength(1);
      expect(processFrame.requires[0].message).toBe('above maximum');

      // Verify failing require in checkMin hits exact frame-local IP
      const rFailB = executePureBytecode(processFn.bytecode, [intArg(50n)]);
      expect(rFailB.ok).toBe(false);
      expect(rFailB.failedState!.ip - 1).toBe(checkMinFrame.requires[0].ip);

      // Verify failing require in process hits exact frame-local IP
      const rFailA = executePureBytecode(processFn.bytecode, [intArg(900n)]);
      expect(rFailA.ok).toBe(false);
      expect(rFailA.failedState!.ip - 1).toBe(processFrame.requires[0].ip);

      // void return function
      const assertPos = getPureFn(artifact.pureFunctions, 'assertPositive');
      expect(assertPos.returns).toEqual([]);
      const rVoidOk = executePureBytecode(assertPos.bytecode, [intArg(5n)]);
      expect(rVoidOk.ok).toBe(true);
      expect(rVoidOk.stack).toEqual([]);
      const rVoidFail = executePureBytecode(assertPos.bytecode, [intArg(0n)]);
      expect(rVoidFail.ok).toBe(false);

      // 0, false, "" falsy returns succeed with empty byte arrays on stack
      const returnFalsy = getPureFn(artifact.pureFunctions, 'returnFalsy');
      const rFalsy = executePureBytecode(returnFalsy.bytecode, [boolArg(true)]);
      expect(rFalsy.ok).toBe(true);
      expect(rFalsy.stack).toEqual([new Uint8Array(), new Uint8Array(), new Uint8Array()]);

      // Unreachable helper still executes live
      const unreachable = getPureFn(artifact.pureFunctions, 'unreachableHelper');
      const rUnreachable = executePureBytecode(unreachable.bytecode, [intArg(3n)]);
      expect(rUnreachable.ok).toBe(true);
      expect(vmNumberToBigInt(rUnreachable.stack[0])).toBe(121n);
    });

    it('excludes global functions with direct, transitive, or mutual-recursive tx/this context impurity', () => {
      const source = `
        function pureOk(int a, int b) returns (int) {
          return a + b;
        }

        function usesTxTime(int t) {
          require(tx.time >= t);
        }

        function usesThisAge(int a) {
          require(this.age >= a);
        }

        function usesTxVersion() returns (int) {
          return tx.version;
        }

        function usesTxLocktime() returns (int) {
          return tx.locktime;
        }

        function usesInputCount() returns (int) {
          return tx.inputs.length;
        }

        function usesOutputCount() returns (int) {
          return tx.outputs.length;
        }

        function usesActiveInputIndex() returns (int) {
          return this.activeInputIndex;
        }

        function usesInputValue(int i) returns (int) {
          return tx.inputs[i].value;
        }

        function usesOutputValue(int i) returns (int) {
          return tx.outputs[i].value;
        }

        function usesTokenCommitment(int i) returns (bytes) {
          return tx.inputs[i].nftCommitment;
        }

        function callsImpureHelper(int x) returns (int) {
          usesTxTime(x);
          return x + 1;
        }

        // Mutual recursion where mutB is impure — BOTH mutA and mutB must be excluded
        function mutA(int n) returns (int) {
          int r = 0;
          if (n > 0) {
            r = mutB(n - 1);
          }
          return r;
        }

        function mutB(int n) returns (int) {
          int r = tx.version;
          if (n > 0) {
            r = mutA(n - 1);
          }
          return r;
        }

        contract C() {
          function spend() {
            require(true);
          }
        }
      `;

      const artifact = compileString(source, { exportPureFunctions: 'all' });
      expect(artifact.pureFunctions!.map((fn) => fn.name)).toEqual(['pureOk']);
    });

    it('supports 0-parameter pure functions, >16 dependency closures (ID >= 17), and LockingBytecode classes live on BCH-2026 VM', () => {
      // Build a 19-function chain f0 -> f1 -> ... -> f18 so target ID is 18 (>= 17, pushdata-encoded ID!)
      const chainFns: string[] = ['function f0(int x) returns (int) { return x + 1; }'];
      for (let i = 1; i <= 18; i += 1) {
        chainFns.push(`function f${i}(int x) returns (int) { return f${i - 1}(x) + 1; }`);
      }

      const source = `
        function answer() returns (int) {
          return 42;
        }

        function assertAlways() {
          require(1 + 1 == 2, "math broke");
        }

        function buildScripts(bytes20 pkh, bytes32 scriptHash, bytes memo) returns (bytes25, bytes35, bytes) {
          bytes25 p2pkh = new LockingBytecodeP2PKH(pkh);
          bytes35 p2sh32 = new LockingBytecodeP2SH32(scriptHash);
          bytes nulldata = new LockingBytecodeNullData([0xbeef, memo]);
          return p2pkh, p2sh32, nulldata;
        }

        ${chainFns.join('\n        ')}

        contract C() {
          function spend() {
            require(true);
          }
        }
      `;

      const artifact = compileString(source, { exportPureFunctions: 'all' });

      const answerFn = getPureFn(artifact.pureFunctions, 'answer');
      expect(answerFn.inputs).toEqual([]);
      expect(answerFn.returns).toEqual([{ type: 'int' }]);
      const rAnswer = executePureBytecode(answerFn.bytecode, []);
      expect(rAnswer.ok, rAnswer.error).toBe(true);
      expect(rAnswer.stack).toHaveLength(1);
      expect(vmNumberToBigInt(rAnswer.stack[0])).toBe(42n);

      const assertAlwaysFn = getPureFn(artifact.pureFunctions, 'assertAlways');
      expect(assertAlwaysFn.inputs).toEqual([]);
      expect(assertAlwaysFn.returns).toEqual([]);
      const rVoid = executePureBytecode(assertAlwaysFn.bytecode, []);
      expect(rVoid.ok, rVoid.error).toBe(true);
      expect(rVoid.stack).toEqual([]);

      const pkh = new Uint8Array(20).fill(0x11);
      const sh = new Uint8Array(32).fill(0x22);
      const memo = strArg('hello');
      const buildScriptsFn = getPureFn(artifact.pureFunctions, 'buildScripts');
      const rScripts = executePureBytecode(buildScriptsFn.bytecode, [pkh, sh, memo]);
      expect(rScripts.ok, rScripts.error).toBe(true);
      expect(rScripts.stack).toHaveLength(3);
      expect(binToHex(rScripts.stack[0])).toBe(`76a914${binToHex(pkh)}88ac`);
      expect(binToHex(rScripts.stack[1])).toBe(`aa20${binToHex(sh)}87`);
      expect(binToHex(rScripts.stack[2])).toBe(`6a02beef05${binToHex(memo)}`);

      // >16 dependency chain (19 OP_DEFINE frames, IDs 0..18 -> IDs 17 and 18 use pushbytes)
      const f18 = getPureFn(artifact.pureFunctions, 'f18');
      const rChain = executePureBytecode(f18.bytecode, [intArg(100n)]);
      expect(rChain.ok, rChain.error).toBe(true);
      expect(vmNumberToBigInt(rChain.stack[0])).toBe(119n);
    });

    it('emits sourceFile on PureFunctionFrame for imported helpers with require()', () => {
      const files = {
        'guards.cash': `
          function requireNonZero(int x) returns (int) {
            require(x != 0, "cannot be zero");
            return x;
          }
        `,
      };

      const source = `
        import "./guards.cash";

        function safeDiv(int a, int b) returns (int) {
          int denominator = requireNonZero(b);
          require(a >= 0, "negative numerator");
          return a / denominator;
        }

        contract C() {
          function spend() {
            require(true);
          }
        }
      `;

      const artifact = compileString(source, { files, exportPureFunctions: 'all' });
      const safeDiv = getPureFn(artifact.pureFunctions, 'safeDiv');
      expect(safeDiv.frames).toHaveLength(2);

      const importedFrame = safeDiv.frames!.find((f) => f.name === 'requireNonZero')!;
      const localFrame = safeDiv.frames!.find((f) => f.name === 'safeDiv')!;

      expect(importedFrame.sourceFile).toBe('guards.cash');
      expect(importedFrame.requires[0].message).toBe('cannot be zero');
      expect(localFrame.sourceFile).toBeUndefined();
      expect('sourceFile' in localFrame).toBe(false);
      expect(localFrame.requires[0].message).toBe('negative numerator');
    });

    it('inlines global constants directly into pure functions (ZERO OP_DEFINE / OP_INVOKE for constants)', () => {
      const source = `
        int constant SCALE = 10000;
        int constant BASE_BPS = 10;
        int constant EXTRA_BPS = BASE_BPS * 2 + 5;
        int constant MIN_OUT = 1000;

        function netAmount(int gross) returns (int) {
          int fee = gross * EXTRA_BPS / SCALE;
          int net = gross - fee;
          require(net >= MIN_OUT, "below min out");
          return net;
        }
      `;

      const lib = compilePureLibraryString(source);
      const netFn = getPureFn(lib.pureFunctions, 'netAmount');
      const outerScript = bytecodeToScript(hexToBin(netFn.bytecode));

      // Only the target pure function itself gets 1 OP_DEFINE + 1 OP_INVOKE; ZERO OP_DEFINE for SCALE/BASE_BPS/EXTRA_BPS/MIN_OUT!
      expect(outerScript.filter((op) => op === Op.OP_DEFINE)).toHaveLength(1);
      expect(outerScript.filter((op) => op === Op.OP_INVOKE)).toHaveLength(1);

      // Inside netAmount's OP_DEFINE body, ZERO OP_INVOKE calls exist — all constants (including transitive chains) are folded!
      const defineIdx = outerScript.indexOf(Op.OP_DEFINE);
      const bodyPush = outerScript[defineIdx - 2];
      expect(bodyPush).toBeInstanceOf(Uint8Array);
      const bodyScript = bytecodeToScript(bodyPush as Uint8Array);
      expect(bodyScript.filter((op) => op === Op.OP_INVOKE)).toHaveLength(0);

      // Live BCH-2026 VM execution
      const resOk = executePureBytecode(netFn.bytecode, [intArg(100_000n)]);
      expect(resOk.ok, resOk.error).toBe(true);
      // 100_000 - (100_000 * 25 / 10000) = 99_750
      expect(vmNumberToBigInt(resOk.stack[0])).toBe(99_750n);

      const resLow = executePureBytecode(netFn.bytecode, [intArg(500n)]);
      expect(resLow.ok).toBe(false);
    });
  });

  describe('Export modes, stripArtifact, standalone libraries, and CLI integration', () => {
    it('respects exportPureFunctions: true / "used" vs "all" reachability filtering', () => {
      const files = {
        'shared.cash': `
          function activeSubHelper(int x) returns (int) {
            return x * 2;
          }

          function activeHelper(int amount, int bps) returns (int) {
            return activeSubHelper(amount) + bps;
          }

          function deadPureHelper(int code) returns (int) {
            return code + 1;
          }

          function deadImpureHelper(int x) returns (int) {
            require(x >= 0);
            return tx.version;
          }
        `,
      };

      const source = `
        import "./shared.cash";

        contract FilteredVault() {
          function check(int amount, int bps) {
            require(activeHelper(amount, bps) > 0);
          }
        }
      `;

      const defaultArtifact = compileString(source, { files });
      expect(defaultArtifact.pureFunctions).toBeUndefined();

      for (const mode of [true, 'used'] as const) {
        const artifact = compileString(source, { files, exportPureFunctions: mode });
        expect(artifact.pureFunctions?.map((f) => f.name).sort()).toEqual(['activeHelper', 'activeSubHelper']);
        expect(artifact.compiler.options?.exportPureFunctions).toBe(mode);
      }

      const allArtifact = compileString(source, { files, exportPureFunctions: 'all' });
      expect(allArtifact.pureFunctions?.map((f) => f.name)).toEqual(['activeSubHelper', 'activeHelper', 'deadPureHelper']);
      expect(allArtifact.compiler.options?.exportPureFunctions).toBe('all');

      const activeFn = getPureFn(allArtifact.pureFunctions, 'activeHelper');
      const activeRes = executePureBytecode(activeFn.bytecode, [intArg(100n), intArg(5n)]);
      expect(activeRes.ok, activeRes.error).toBe(true);
      expect(vmNumberToBigInt(activeRes.stack[0])).toBe(205n);

      const deadFn = getPureFn(allArtifact.pureFunctions, 'deadPureHelper');
      const deadRes = executePureBytecode(deadFn.bytecode, [intArg(-10n)]);
      expect(deadRes.ok, deadRes.error).toBe(true);
      expect(vmNumberToBigInt(deadRes.stack[0])).toBe(-9n);
    });

    it('preserves executable pureFunctions when debug info is stripped via stripArtifact', () => {
      const source = `
        int constant FACTOR = 3;

        function scale(int x) returns (int) {
          require(x >= 0, "negative");
          return x * FACTOR;
        }

        contract C(int target) {
          function spend(int a) {
            int b = scale(a);
            require(b == target);
          }
        }
      `;

      const artifact = compileString(source, { exportPureFunctions: true });
      const cloned = structuredClone(artifact);
      const stripped = stripArtifact(cloned);
      expect('debug' in stripped).toBe(false);
      expect(stripped.pureFunctions).toEqual(artifact.pureFunctions);

      const scaleFn = getPureFn(stripped.pureFunctions, 'scale');
      const res = executePureBytecode(scaleFn.bytecode, [intArg(9n)]);
      expect(res.ok, res.error).toBe(true);
      expect(vmNumberToBigInt(res.stack[0])).toBe(27n);
    });

    it('compiles standalone pure libraries (no contract block) via compilePureLibraryString and compilePureLibraryFile', () => {
      const files = {
        'constants.cash': `
          int constant BIAS = 5;
        `,
      };

      const librarySource = `
        pragma cashscript ^0.14.0;
        import "./constants.cash";

        function shiftPoint(int x, int y, int dx, int dy) returns (int, int) {
          return x + dx + BIAS, y + dy + BIAS;
        }

        function impureSkipped() returns (int) {
          return tx.version;
        }
      `;

      // Normal compileString MUST still throw MissingContractError when no contract block exists
      expect(() => compileString(librarySource, { files })).toThrow(MissingContractError);

      // Standalone pure library compilation succeeds without a contract block
      const lib = compilePureLibraryString(librarySource, { files });
      expect(lib.pureFunctions.map((fn) => fn.name)).toEqual(['shiftPoint']);
      expect(lib.pureFunctions[0].inputs).toEqual([
        { name: 'x', type: 'int' },
        { name: 'y', type: 'int' },
        { name: 'dx', type: 'int' },
        { name: 'dy', type: 'int' },
      ]);
      expect(lib.pureFunctions[0].returns).toEqual([{ type: 'int' }, { type: 'int' }]);
      expect(lib.source).toBe(librarySource);
      expect(lib.compiler.name).toBe('cashc');
      expect(lib.compiler.options?.exportPureFunctions).toBe('all');
      expect(typeof lib.updatedAt).toBe('string');

      const res = executePureBytecode(lib.pureFunctions[0].bytecode, [intArg(10n), intArg(20n), intArg(2n), intArg(3n)]);
      expect(res.ok).toBe(true);
      expect(vmNumberToBigInt(res.stack[0])).toBe(17n);
      expect(vmNumberToBigInt(res.stack[1])).toBe(28n);

      // Pure library with only constants or impure functions returns empty pureFunctions array
      const emptyLib = compilePureLibraryString('int constant ONLY_CONST = 7;');
      expect(emptyLib.pureFunctions).toEqual([]);

      // Invalid syntax in a pure library still throws ParseError
      expect(() => compilePureLibraryString('function broken(int x { return x; }')).toThrow(ParseError);

      // Test compilePureLibraryFile and compileFile from disk with a relative import
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cashc-pure-lib-'));
      try {
        fs.writeFileSync(path.join(tmpDir, 'constants.cash'), files['constants.cash']);
        const libPath = path.join(tmpDir, 'lib.cash');
        fs.writeFileSync(libPath, librarySource);

        expect(() => compileFile(libPath)).toThrow(MissingContractError);

        const fromDisk = compilePureLibraryFile(libPath);
        expect(fromDisk.pureFunctions).toEqual(lib.pureFunctions);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('supports --export-pure and --pure-library CLI flags on cashc-cli', () => {
      const cliPath = path.resolve(__dirname, '../dist/cashc-cli.js');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cashc-cli-pure-'));
      try {
        const contractPath = path.join(tmpDir, 'pure_cli.cash');
        fs.writeFileSync(
          contractPath,
          `
          function square(int n) returns (int) {
            return n * n;
          }

          function unusedCube(int n) returns (int) {
            return n * n * n;
          }

          contract SquareContract() {
            function check(int x) {
              require(square(x) >= 0);
            }
          }
          `,
        );

        // --export-pure (default = used)
        const stdout = execFileSync(process.execPath, [cliPath, '--export-pure', contractPath], { encoding: 'utf-8' });
        const parsed = JSON.parse(stdout);
        expect(parsed.pureFunctions.map((f: ArtifactPureFunction) => f.name)).toEqual(['square']);
        expect(parsed.compiler.options.exportPureFunctions).toBe(true);

        const res = executePureBytecode(parsed.pureFunctions[0].bytecode, [intArg(12n)]);
        expect(res.ok).toBe(true);
        expect(vmNumberToBigInt(res.stack[0])).toBe(144n);

        // --export-pure=used vs --export-pure=all
        const usedOut = JSON.parse(
          execFileSync(process.execPath, [cliPath, '--export-pure=used', contractPath], { encoding: 'utf-8' }),
        );
        expect(usedOut.pureFunctions.map((f: ArtifactPureFunction) => f.name)).toEqual(['square']);
        expect(usedOut.compiler.options.exportPureFunctions).toBe('used');

        const allOut = JSON.parse(
          execFileSync(process.execPath, [cliPath, '--export-pure=all', contractPath], { encoding: 'utf-8' }),
        );
        expect(allOut.pureFunctions.map((f: ArtifactPureFunction) => f.name)).toEqual(['square', 'unusedCube']);
        expect(allOut.compiler.options.exportPureFunctions).toBe('all');

        // Invalid --export-pure modes (both `=` and space-separated)
        expect(() =>
          execFileSync(process.execPath, [cliPath, '--export-pure=invalid', contractPath], { stdio: 'pipe' }),
        ).toThrow();
        expect(() =>
          execFileSync(process.execPath, [cliPath, '--export-pure', 'invalid', contractPath], { stdio: 'pipe' }),
        ).toThrow();

        // --pure-library compiles a standalone contract-less library file (JSON & TS + -o)
        const libPath = path.join(tmpDir, 'math_lib.cash');
        fs.writeFileSync(
          libPath,
          `
          function addOne(int n) returns (int) {
            return n + 1;
          }
          `,
        );

        const libStdout = execFileSync(process.execPath, [cliPath, '--pure-library', libPath], { encoding: 'utf-8' });
        const libParsed = JSON.parse(libStdout);
        expect(libParsed.pureFunctions).toHaveLength(1);
        expect(libParsed.pureFunctions[0].name).toBe('addOne');
        expect(vmNumberToBigInt(executePureBytecode(libParsed.pureFunctions[0].bytecode, [intArg(41n)]).stack[0])).toBe(42n);

        const tsOutPath = path.join(tmpDir, 'math_lib.artifact.ts');
        execFileSync(process.execPath, [cliPath, '--pure-library', '-f', 'ts', '-o', tsOutPath, libPath], {
          encoding: 'utf-8',
        });
        const tsContent = fs.readFileSync(tsOutPath, 'utf-8');
        expect(tsContent).toContain('export default {');
        expect(tsContent).toContain("name: 'addOne'");
        expect(tsContent).toContain('as const;');

        // --pure-library rejects incompatible flags cleanly
        for (const badFlag of ['--asm', '--hex', '--opcount', '--size']) {
          expect(() =>
            execFileSync(process.execPath, [cliPath, '--pure-library', badFlag, libPath], { stdio: 'pipe' }),
          ).toThrow();
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
