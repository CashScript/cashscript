import { binToHex, hexToBin, secp256k1, sha256 } from '@bitauth/libauth';
import { Op, Script, encodeInt, scriptToBytecode } from '@cashscript/utils';
import { compilePureLibraryString, compileString } from 'cashc';
import {
  Contract,
  MockNetworkProvider,
  PureFunctionEvaluationError,
  PureFunctionSource,
  SignatureTemplate,
  TransactionBuilder,
  TypeError as CashScriptTypeError,
  createPureEvaluator,
  evalPureFunction,
  getPureFunctionOperationCost,
  randomUtxo,
} from '../src/index.js';
import { alicePriv, alicePub } from './fixture/vars.js';

/** Build a self-contained pure-function bytecode: `<body_i> <id_i> OP_DEFINE ... <targetId> OP_INVOKE`. */
function buildDefinedProgram(frames: Array<{ id: number; body: Script }>, targetId: number): string {
  const script: Script = [];
  for (const frame of frames) {
    script.push(scriptToBytecode(frame.body), encodeInt(BigInt(frame.id)), Op.OP_DEFINE);
  }
  script.push(encodeInt(BigInt(targetId)), Op.OP_INVOKE);
  return binToHex(scriptToBytecode(script));
}

// Hand-crafted BCH-2026 OP_DEFINE / OP_INVOKE pure library fixture (no Contract needed)
const mathLibrary = {
  pureFunctions: [
    {
      // sub(a, b) -> a - b (inputs[0]=a deepest, inputs[1]=b on top -> OP_SUB computes a - b)
      name: 'sub',
      inputs: [
        { name: 'a', type: 'int' },
        { name: 'b', type: 'int' },
      ],
      returns: [{ type: 'int' }],
      bytecode: buildDefinedProgram([{ id: 0, body: [Op.OP_SUB] }], 0),
    },
    {
      // isPositive(x) -> x > 0
      name: 'isPositive',
      inputs: [{ name: 'x', type: 'int' }],
      returns: [{ type: 'bool' }],
      bytecode: buildDefinedProgram([{ id: 0, body: [encodeInt(0n), Op.OP_GREATERTHAN] }], 0),
    },
    {
      // concatStrings(a, b) -> a + b (tests empty string "" and UTF-8 round-trip)
      name: 'concatStrings',
      inputs: [
        { name: 'a', type: 'string' },
        { name: 'b', type: 'string' },
      ],
      returns: [{ type: 'string' }],
      bytecode: buildDefinedProgram([{ id: 0, body: [Op.OP_CAT] }], 0),
    },
    {
      // echoBytes(data) -> data (tests empty Uint8Array and arbitrary bytes)
      name: 'echoBytes',
      inputs: [{ name: 'data', type: 'bytes' }],
      returns: [{ type: 'bytes' }],
      bytecode: buildDefinedProgram([{ id: 0, body: [Op.OP_NOP] }], 0),
    },
    {
      // echoBytes4(data) -> data (tests fixed-size bytesN)
      name: 'echoBytes4',
      inputs: [{ name: 'data', type: 'bytes4' }],
      returns: [{ type: 'bytes4' }],
      bytecode: buildDefinedProgram([{ id: 0, body: [Op.OP_NOP] }], 0),
    },
    {
      // echoCrypto(pk, s, ds) -> (pk, s, ds)
      name: 'echoCrypto',
      inputs: [
        { name: 'pk', type: 'pubkey' },
        { name: 's', type: 'sig' },
        { name: 'ds', type: 'datasig' },
      ],
      returns: [{ type: 'pubkey' }, { type: 'sig' }, { type: 'datasig' }],
      bytecode: buildDefinedProgram([{ id: 0, body: [Op.OP_NOP] }], 0),
    },
    {
      // assertPositive(x) -> void (requires x > 0, leaves 0 items on stack)
      // Body: [0] 0 (ip 0), OP_GREATERTHAN (ip 1), OP_VERIFY (ip 2)
      name: 'assertPositive',
      inputs: [{ name: 'x', type: 'int' }],
      returns: [],
      bytecode: buildDefinedProgram([{ id: 0, body: [encodeInt(0n), Op.OP_GREATERTHAN, Op.OP_VERIFY] }], 0),
      frames: [
        {
          id: 0,
          name: 'assertPositive',
          requires: [{ ip: 2, line: 12, message: 'Value must be positive' }],
        },
      ],
    },
    {
      // divmod(a, b) -> (a / b, a % b)
      // Stack starts: [a, b]. OP_2DUP -> [a, b, a, b]. OP_DIV -> [a, b, q].
      // OP_ROT -> [b, q, a]. OP_ROT -> [q, a, b]. OP_MOD -> [q, r] (returns[0]=q deepest, returns[1]=r top).
      name: 'divmod',
      inputs: [
        { name: 'a', type: 'int' },
        { name: 'b', type: 'int' },
      ],
      returns: [{ type: 'int' }, { type: 'int' }],
      bytecode: buildDefinedProgram([{ id: 0, body: [Op.OP_2DUP, Op.OP_DIV, Op.OP_ROT, Op.OP_ROT, Op.OP_MOD] }], 0),
    },
    {
      // outerCheck(x) calls innerGuard(x) where innerGuard fails a require at ip 2
      // innerGuard (id 0): [10 (ip 0), OP_GREATERTHANOREQUAL (ip 1), OP_VERIFY (ip 2)] -> leaves empty stack
      // outerCheck (id 1): [OP_DUP, 0, OP_INVOKE] -> returns x after guard passes
      name: 'outerCheck',
      inputs: [{ name: 'x', type: 'int' }],
      returns: [{ type: 'int' }],
      bytecode: buildDefinedProgram(
        [
          { id: 0, body: [encodeInt(10n), Op.OP_GREATERTHANOREQUAL, Op.OP_VERIFY] },
          { id: 1, body: [Op.OP_DUP, encodeInt(0n), Op.OP_INVOKE] },
        ],
        1,
      ),
      frames: [
        {
          id: 0,
          name: 'innerGuard',
          requires: [{ ip: 2, line: 4, message: 'inner guard: x must be >= 10' }],
        },
        {
          id: 1,
          name: 'outerCheck',
          requires: [],
        },
      ],
    },
    {
      // safeDivide(a, b) -> a / b (no require guards; triggers VM division-by-zero when b == 0)
      name: 'safeDivide',
      inputs: [
        { name: 'a', type: 'int' },
        { name: 'b', type: 'int' },
      ],
      returns: [{ type: 'int' }],
      bytecode: buildDefinedProgram([{ id: 0, body: [Op.OP_DIV] }], 0),
    },
    {
      // constantAnswer() -> 42 (0-arg function for testing optional args on evalPureFunction)
      name: 'constantAnswer',
      inputs: [],
      returns: [{ type: 'int' }],
      bytecode: buildDefinedProgram([{ id: 0, body: [encodeInt(42n)] }], 0),
    },
  ],
} as const;

describe('Local CashVM Pure Function Runner (#546)', () => {
  it('evaluates int arithmetic including falsy 0n and negative results with exact argument order', () => {
    expect(evalPureFunction(mathLibrary, 'sub', [10n, 3n])).toBe(7n);
    expect(evalPureFunction(mathLibrary, 'sub', [3n, 10n])).toBe(-7n);
    // 0n is falsy in Bitcoin Script — must succeed without failing cleanstack/truthiness
    expect(evalPureFunction(mathLibrary, 'sub', [42n, 42n])).toBe(0n);
    expect(evalPureFunction(mathLibrary, 'sub', [0n, 1n])).toBe(-1n);
  });

  it('evaluates bool, string, bytes, bytesN, pubkey, sig, datasig, and void returns including falsy/empty values', () => {
    const lib = createPureEvaluator(mathLibrary);

    const isPosFalse: boolean = lib.isPositive(0n);
    const isPosNeg: boolean = lib.isPositive(-5n);
    const isPosTrue: boolean = lib.isPositive(9n);
    expect(isPosFalse).toBe(false);
    expect(isPosNeg).toBe(false);
    expect(isPosTrue).toBe(true);

    const emptyStr: string = lib.concatStrings('', '');
    const helloStr: string = lib.concatStrings('hi', '!');
    expect(emptyStr).toBe('');
    expect(helloStr).toBe('hi!');

    const emptyBytes: Uint8Array = lib.echoBytes(new Uint8Array());
    const sampleBytes: Uint8Array = lib.echoBytes('0xdeadbeef');
    expect(emptyBytes).toEqual(new Uint8Array());
    expect(sampleBytes).toEqual(hexToBin('deadbeef'));

    const fixedBytes: Uint8Array = lib.echoBytes4('0x01020304');
    expect(fixedBytes).toEqual(hexToBin('01020304'));

    const sigBytes = new Uint8Array(65).fill(0xaa);
    const dataSigBytes = new Uint8Array(64).fill(0xbb);
    const [outPk, outSig, outDataSig]: [Uint8Array, Uint8Array, Uint8Array] = lib.echoCrypto(
      alicePub,
      sigBytes,
      dataSigBytes,
    );
    expect(outPk).toEqual(alicePub);
    expect(outSig).toEqual(sigBytes);
    expect(outDataSig).toEqual(dataSigBytes);

    // void function leaves 0 items on stack and returns undefined
    const voidResult: void = lib.assertPositive(1n);
    expect(voidResult).toBeUndefined();
  });

  it('evaluates multi-return tuples in exact stack order (returns[0] deepest, returns[M-1] top)', () => {
    const lib = createPureEvaluator(mathLibrary);

    const [quotient, remainder]: [bigint, bigint] = lib.divmod(17n, 5n);
    expect(quotient).toBe(3n);
    expect(remainder).toBe(2n);

    expect(lib.divmod(10n, 5n)).toEqual([2n, 0n]);
  });

  it('attributes require() failures to frame-local require messages and line numbers', () => {
    const lib = createPureEvaluator(mathLibrary);

    try {
      lib.assertPositive(0n);
      expect.unreachable('Expected PureFunctionEvaluationError');
    } catch (error) {
      expect(error).toBeInstanceOf(PureFunctionEvaluationError);
      const evalErr = error as PureFunctionEvaluationError;
      expect(evalErr.functionName).toBe('assertPositive');
      expect(evalErr.frameName).toBe('assertPositive');
      expect(evalErr.requireMessage).toBe('Value must be positive');
      expect(evalErr.line).toBe(12);
      expect(evalErr.message).toContain('Value must be positive');
      expect(evalErr.message).toContain('line 12');
    }

    // Nested OP_INVOKE frame attribution (outerCheck -> innerGuard)
    expect(lib.outerCheck(10n)).toBe(10n);
    try {
      lib.outerCheck(9n);
      expect.unreachable('Expected PureFunctionEvaluationError');
    } catch (error) {
      expect(error).toBeInstanceOf(PureFunctionEvaluationError);
      const evalErr = error as PureFunctionEvaluationError;
      expect(evalErr.functionName).toBe('outerCheck');
      expect(evalErr.frameName).toBe('innerGuard');
      expect(evalErr.requireMessage).toBe('inner guard: x must be >= 10');
      expect(evalErr.line).toBe(4);
      expect(evalErr.message).toContain('inner guard: x must be >= 10');
      expect(evalErr.message).toContain('innerGuard');
    }
  });

  it('falls back cleanly to raw VM errors when frame metadata is stripped', () => {
    const strippedSource: PureFunctionSource = {
      pureFunctions: [
        {
          ...mathLibrary.pureFunctions.find((f) => f.name === 'assertPositive')!,
          frames: undefined,
        },
      ],
    };

    try {
      evalPureFunction(strippedSource, 'assertPositive', [0n]);
      expect.unreachable('Expected PureFunctionEvaluationError');
    } catch (error) {
      expect(error).toBeInstanceOf(PureFunctionEvaluationError);
      const evalErr = error as PureFunctionEvaluationError;
      expect(evalErr.functionName).toBe('assertPositive');
      expect(evalErr.requireMessage).toBeUndefined();
      expect(evalErr.frameName).toBeUndefined();
      expect(evalErr.line).toBeUndefined();
      expect(evalErr.vmError.length).toBeGreaterThan(0);
    }
  });

  it('throws PureFunctionEvaluationError on raw VM errors like division by zero', () => {
    const lib = createPureEvaluator(mathLibrary);

    expect(lib.safeDivide(10n, 2n)).toBe(5n);

    try {
      lib.safeDivide(10n, 0n);
      expect.unreachable('Expected PureFunctionEvaluationError');
    } catch (error) {
      expect(error).toBeInstanceOf(PureFunctionEvaluationError);
      const evalErr = error as PureFunctionEvaluationError;
      expect(evalErr.functionName).toBe('safeDivide');
      expect(evalErr.requireMessage).toBeUndefined();
      expect(evalErr.vmError).toMatch(/divide.*zero/i);
    }
  });

  it('validates argument counts, types, SignatureTemplate rejection, and missing functions', () => {
    expect(() => evalPureFunction(mathLibrary, 'sub', [1n] as unknown as [bigint, bigint])).toThrow(
      /Incorrect number of arguments/,
    );
    expect(() => evalPureFunction(mathLibrary, 'sub', [1n, 'bad'] as unknown as [bigint, bigint])).toThrow(
      /Found type 'string' where type 'int' was expected/,
    );
    expect(() =>
      evalPureFunction(mathLibrary, 'echoBytes', [new SignatureTemplate(alicePriv)] as unknown as [Uint8Array]),
    ).toThrow(/Cannot use SignatureTemplate/);
    expect(() => evalPureFunction(mathLibrary as PureFunctionSource, 'nonExistent', [])).toThrow(
      /Pure function 'nonExistent' not found/,
    );
    expect(() => evalPureFunction({} as PureFunctionSource, 'anything', [])).toThrow(/exportPureFunctions: true/);

    // Non-plain objects like Date must be rejected with CashScript's TypeError
    expect(() => evalPureFunction(mathLibrary, 'sub', [new Date() as unknown as bigint, 1n])).toThrow(CashScriptTypeError);
    expect(() => evalPureFunction(mathLibrary, 'sub', [new Date() as unknown as bigint, 1n])).toThrow(
      /Found type 'object' where type 'int' was expected/,
    );

    // 0-arg pure function allows omitting args
    expect(evalPureFunction(mathLibrary, 'constantAnswer')).toBe(42n);
    expect(evalPureFunction(mathLibrary, 'constantAnswer', [])).toBe(42n);
  });

  it('does not falsely attribute require() failures across identical-body frames and propagates sourceFile', () => {
    const identicalBodySource: PureFunctionSource = {
      pureFunctions: [
        {
          name: 'rawAssertEqual',
          inputs: [
            { name: 'a', type: 'int' },
            { name: 'b', type: 'int' },
          ],
          returns: [],
          bytecode: buildDefinedProgram(
            [
              { id: 0, body: [Op.OP_EQUALVERIFY] },
              { id: 1, body: [Op.OP_EQUALVERIFY] },
            ],
            0,
          ),
          frames: [
            {
              id: 1,
              name: 'requireEqual',
              sourceFile: 'guards.cash',
              requires: [{ ip: 0, line: 9, message: 'WRONG ATTRIBUTION: from requireEqual' }],
            },
          ],
        },
        {
          name: 'importedGuard',
          inputs: [{ name: 'x', type: 'int' }],
          returns: [],
          bytecode: buildDefinedProgram([{ id: 0, body: [encodeInt(0n), Op.OP_GREATERTHAN, Op.OP_VERIFY] }], 0),
          frames: [
            {
              id: 0,
              name: 'importedGuard',
              sourceFile: 'lib/math.cash',
              requires: [{ ip: 2, line: 17, message: 'x must be > 0' }],
            },
          ],
        },
      ],
    };

    try {
      evalPureFunction(identicalBodySource, 'rawAssertEqual', [1n, 2n]);
      expect.unreachable('Expected PureFunctionEvaluationError');
    } catch (error) {
      expect(error).toBeInstanceOf(PureFunctionEvaluationError);
      const evalErr = error as PureFunctionEvaluationError;
      expect(evalErr.requireMessage).toBeUndefined();
      expect(evalErr.frameName).toBeUndefined();
      expect(evalErr.message).not.toContain('WRONG ATTRIBUTION');
    }

    try {
      evalPureFunction(identicalBodySource, 'importedGuard', [0n]);
      expect.unreachable('Expected PureFunctionEvaluationError');
    } catch (error) {
      expect(error).toBeInstanceOf(PureFunctionEvaluationError);
      const evalErr = error as PureFunctionEvaluationError;
      expect(evalErr.requireMessage).toBe('x must be > 0');
      expect(evalErr.sourceFile).toBe('lib/math.cash');
      expect(evalErr.line).toBe(17);
      expect(evalErr.message).toContain('lib/math.cash:17');
    }
  });

  it('uses null-prototype maps for createPureEvaluator and lazy memoized contract.eval and handles __proto__ safely', () => {
    const protoSource: PureFunctionSource = {
      pureFunctions: [
        {
          name: '__proto__',
          inputs: [],
          returns: [{ type: 'int' }],
          bytecode: buildDefinedProgram([{ id: 0, body: [encodeInt(7n)] }], 0),
        },
      ],
    };

    const evaluator = createPureEvaluator(protoSource);
    expect(Object.getPrototypeOf(evaluator)).toBeNull();
    expect('toString' in evaluator).toBe(false);
    const protoKey = '__proto__';
    expect(Object.prototype.hasOwnProperty.call(evaluator, protoKey)).toBe(true);
    expect(evaluator[protoKey]()).toBe(7n);

    const provider = new MockNetworkProvider();
    const contract = new Contract(
      {
        contractName: 'LazyEvalDemo',
        constructorInputs: [],
        abi: [{ name: 'noop', inputs: [] }],
        pureFunctions: mathLibrary.pureFunctions,
        bytecode: 'OP_1',
        source: '',
        compiler: { name: 'cashc', version: '0.14.1' },
        updatedAt: '2026-12-18T00:00:00.000Z',
      },
      [],
      { provider },
    );

    // Lazy getter: no own `eval` property created in constructor, memoized on first access
    expect(Object.prototype.hasOwnProperty.call(contract, 'eval')).toBe(false);
    const firstEval = contract.eval;
    expect(contract.eval).toBe(firstEval);
    expect(Object.getPrototypeOf(firstEval)).toBeNull();
    expect('toString' in firstEval).toBe(false);
    expect(firstEval.sub(15n, 4n)).toBe(11n);
  });

  it('caches decoded locking instructions per pure function entry and invalidates when bytecode changes', () => {
    const mutableEntry = {
      name: 'op',
      inputs: [
        { name: 'a', type: 'int' },
        { name: 'b', type: 'int' },
      ],
      returns: [{ type: 'int' }],
      bytecode: buildDefinedProgram([{ id: 0, body: [Op.OP_ADD] }], 0),
    };
    const source: PureFunctionSource = { pureFunctions: [mutableEntry] };

    // Repeated calls hit the WeakMap cache cleanly
    expect(evalPureFunction(source, 'op', [10n, 4n])).toBe(14n);
    expect(evalPureFunction(source, 'op', [20n, 5n])).toBe(25n);

    // Mutating bytecode invalidates the cache entry cleanly
    mutableEntry.bytecode = buildDefinedProgram([{ id: 0, body: [Op.OP_SUB] }], 0);
    expect(evalPureFunction(source, 'op', [10n, 4n])).toBe(6n);
  });

  it('wraps runtime decode errors and malformed return sizes/bytecode in PureFunctionEvaluationError', () => {
    const badReturnSource: PureFunctionSource = {
      pureFunctions: [
        {
          // Pushes non-minimal negative zero 0x80 for an int return
          name: 'nonMinimalInt',
          inputs: [],
          returns: [{ type: 'int' }],
          bytecode: buildDefinedProgram([{ id: 0, body: [hexToBin('80')] }], 0),
        },
        {
          // Pushes 2 bytes for a bytes4 return
          name: 'shortBytes4',
          inputs: [],
          returns: [{ type: 'bytes4' }],
          bytecode: buildDefinedProgram([{ id: 0, body: [hexToBin('0102')] }], 0),
        },
        {
          name: 'nonStringBytecode',
          inputs: [],
          returns: [],
          bytecode: undefined as unknown as string,
        },
        {
          name: 'invalidHexBytecode',
          inputs: [],
          returns: [],
          bytecode: 'zzzz',
        },
      ],
    };

    expect(() => evalPureFunction(badReturnSource, 'nonMinimalInt', [])).toThrow(PureFunctionEvaluationError);
    expect(() => evalPureFunction(badReturnSource, 'nonMinimalInt', [])).toThrow(/Failed to decode int return value/);

    expect(() => evalPureFunction(badReturnSource, 'shortBytes4', [])).toThrow(PureFunctionEvaluationError);
    expect(() => evalPureFunction(badReturnSource, 'shortBytes4', [])).toThrow(
      /Return value for type 'bytes4' requires exactly 4 bytes, got 2/,
    );

    expect(() => evalPureFunction(badReturnSource, 'nonStringBytecode', [])).toThrow(PureFunctionEvaluationError);
    expect(() => evalPureFunction(badReturnSource, 'invalidHexBytecode', [])).toThrow(PureFunctionEvaluationError);
  });
});

describe('End-to-end cashc -> cashscript #546 integration', () => {
  const protocolSource = `
    pragma cashscript ^0.14.0;

    int constant BASE_BPS = 10000;

    function applyBps(int amount, int bps) returns (int) {
      require(bps >= 0, "negative bps");
      return (amount * bps) / BASE_BPS;
    }

    function calcBorrowAndFee(int collateralSats, int price, int feeBps) returns (int, int) {
      require(collateralSats > 0, "zero collateral");
      int maxBorrow = (collateralSats * price) / 110;
      int fee = applyBps(maxBorrow, feeBps);
      return maxBorrow, fee;
    }

    function verifyOracleMsg(datasig s, bytes msg, pubkey pk) returns (bool) {
      return checkDataSig(s, msg, pk);
    }

    function requireOracleMsg(datasig s, bytes msg, pubkey pk) {
      require(checkDataSig(s, msg, pk), "invalid oracle signature");
    }

    function checkNonZero(int x) {
      require(x != 0, "must be non-zero");
    }

    function readsTxContext() returns (int) {
      return tx.inputs.length;
    }

    contract FeeVault(int expectedCollateral) {
      function borrow(int price, int feeBps, int expectedFee) {
        int maxBorrow, int fee = calcBorrowAndFee(expectedCollateral, price, feeBps);
        require(maxBorrow > 0);
        require(fee == expectedFee);
      }
    }
  `;

  it('compiles with cashc, evaluates pure helpers off-chain (with & without debug), and spends via MockNetworkProvider', async () => {
    const fullArtifact = compileString(protocolSource, { exportPureFunctions: 'all' });
    const strippedArtifact = { ...fullArtifact, debug: undefined };

    for (const artifact of [fullArtifact, strippedArtifact]) {
      // Context-dependent global function MUST be excluded
      expect(artifact.pureFunctions?.map((f) => f.name)).not.toContain('readsTxContext');

      const provider = new MockNetworkProvider();
      const contract = new Contract(artifact, [11_000n], { provider });

      // 1. Transitive pure math (with global constant + tuple return)
      const [maxBorrow, fee] = contract.eval.calcBorrowAndFee(11_000n, 100n, 50n) as [bigint, bigint];
      expect(maxBorrow).toBe(10_000n);
      expect(fee).toBe(50n);

      // 2. checkDataSig pure oracle helper (valid, empty -> false, tampered -> NULLFAIL)
      const msg = new TextEncoder().encode('price=100');
      const sig = secp256k1.signMessageHashSchnorr(alicePriv, sha256.hash(msg));
      expect(typeof sig).not.toBe('string');
      expect(contract.eval.verifyOracleMsg(sig as Uint8Array, msg, alicePub)).toBe(true);
      expect(contract.eval.verifyOracleMsg(new Uint8Array(), msg, alicePub)).toBe(false);
      // On BCH, OP_CHECKDATASIG with a non-empty invalid signature triggers NULLFAIL
      expect(() =>
        contract.eval.verifyOracleMsg(sig as Uint8Array, new TextEncoder().encode('price=101'), alicePub),
      ).toThrow(/NULLFAIL/);
      // require(checkDataSig(...), "invalid oracle signature") still attributes the require message on NULLFAIL
      expect(() =>
        contract.eval.requireOracleMsg(sig as Uint8Array, new TextEncoder().encode('price=101'), alicePub),
      ).toThrow(/invalid oracle signature/);

      // 3. void return + require message attribution (direct & nested callee)
      expect(contract.eval.checkNonZero(7n)).toBeUndefined();
      expect(() => contract.eval.checkNonZero(0n)).toThrow(/must be non-zero/);
      expect(() => contract.eval.calcBorrowAndFee(0n, 100n, 50n)).toThrow(/zero collateral/);
      expect(() => contract.eval.calcBorrowAndFee(11_000n, 100n, -1n)).toThrow(/negative bps/);

      // 4. Spend contract live in MockNetworkProvider using the off-chain evaluated fee
      provider.addUtxo(contract.address, randomUtxo({ satoshis: 10_000n }));
      const [utxo] = await contract.getUtxos();
      const tx = await new TransactionBuilder({ provider })
        .addInput(utxo, contract.unlock.borrow(100n, 50n, fee))
        .addOutput({ to: contract.address, amount: 9_000n })
        .send();
      expect(tx.txid).toHaveLength(64);
    }
  });

  it('compiles and evaluates a standalone contract-less pure library (.cash -> createPureEvaluator)', () => {
    const libSource = `
      pragma cashscript ^0.14.0;

      function sumUpTo(int n) returns (int) {
        int acc = 0;
        int i = 1;
        while (i <= n) {
          acc = acc + i;
          i = i + 1;
        }
        return acc;
      }

      function falsyValues() returns (int, bool, string) {
        return 0, false, "";
      }
    `;

    const libArtifact = compilePureLibraryString(libSource);
    const evaluator = createPureEvaluator(libArtifact);

    expect(evaluator.sumUpTo(10n)).toBe(55n);
    expect(evaluator.sumUpTo(0n)).toBe(0n);
    expect(evaluator.falsyValues()).toEqual([0n, false, '']);
  });

  it('only exposes contract-reachable pure functions under exportPureFunctions: "used"', () => {
    const source = `
      pragma cashscript ^0.14.0;

      function usedDouble(int x) returns (int) {
        return x * 2;
      }

      function unusedTriple(int x) returns (int) {
        return x * 3;
      }

      contract Gate() {
        function spend(int x) {
          require(usedDouble(x) > 0);
        }
      }
    `;

    const artifact = compileString(source, { exportPureFunctions: 'used' });
    expect(artifact.pureFunctions?.map((f) => f.name)).toEqual(['usedDouble']);

    const provider = new MockNetworkProvider();
    const contract = new Contract(artifact, [], { provider });
    expect(contract.eval.usedDouble(21n)).toBe(42n);
    expect('unusedTriple' in contract.eval).toBe(false);
  });
});

describe('operation cost of pure functions', () => {
  const artifact = compileString(
    `
    function sumTo(int n) returns (int) {
      int sum = 0;
      for (int i = 0; i < n; i++) { sum += i; }
      return sum;
    }
    contract Test() { function spend(int n, int total) { require(sumTo(n) == total); } }`,
    { exportPureFunctions: true },
  );

  const spend = (n: bigint): (() => unknown) => {
    const provider = new MockNetworkProvider();
    const contract = new Contract(artifact, [], { provider });
    const utxo = provider.addUtxo(contract.address, randomUtxo({ satoshis: 100_000_000n }));
    return () =>
      new TransactionBuilder({ provider })
        .addInput(utxo, contract.unlock.spend(n, (n * (n - 1n)) / 2n))
        .addOutput({ to: contract.address, amount: 1000n })
        .debug();
  };

  it('grows with the work that a function does', () => {
    const cost = getPureFunctionOperationCost(artifact, 'sumTo', [5n]);
    expect(cost).toBeGreaterThan(5 * 100);
    expect(getPureFunctionOperationCost(artifact, 'sumTo', [10n])).toBeGreaterThan(cost + 5 * 100);
  });

  it('shows that a call which works off-chain is too expensive on-chain', () => {
    // An input gets a budget of 800 for every byte of its unlocking script (under 100 here), plus 41 bytes
    const budget = 800 * (100 + 41);

    expect(evalPureFunction(artifact, 'sumTo', [200n])).toBe(19_900n);
    expect(getPureFunctionOperationCost(artifact, 'sumTo', [200n])).toBeGreaterThan(budget);
    expect(spend(200n)).toThrow(/operation cost/i);
    expect(spend(5n)).not.toThrow();
  });
});
