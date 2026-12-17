import {
  bigIntToVmNumber,
  binToHex,
  createTestAuthenticationProgramBch,
  createVirtualMachineBch2026,
  encodeDataPush,
  flattenBinArray,
} from '@bitauth/libauth';
import {
  asmToBytecode,
  asmToScript,
  DebugFrame,
  InlineRange,
  LogEntry,
  optimiseBytecode,
  OptimiseBytecodeResult,
  PositionHint,
  range,
  RequireStatement,
  scriptToAsm,
  SingleLocationData,
  SourceTagEntry,
  SourceTagKind,
} from '../src/index.js';

describe('optimiseBytecode()', () => {
  describe('optimisations for any stack depth or push', () => {
    const push76 = 'aa'.repeat(76);
    const fixtures = [
      { name: 'updates the top item in place', asm: 'OP_DUP OP_1ADD OP_NIP', expected: 'OP_1ADD' },
      { name: 'updates a deeper item in place', asm: 'OP_OVER OP_1ADD OP_ROT OP_DROP', expected: 'OP_SWAP OP_1ADD' },
      {
        name: 'updates depth 2 in place using OP_ROT',
        asm: 'OP_2 OP_PICK OP_1ADD OP_3 OP_ROLL OP_DROP',
        expected: 'OP_ROT OP_1ADD',
      },
      {
        name: 'updates across the OP_16 to 17 boundary in place',
        asm: 'OP_16 OP_PICK OP_1ADD 11 OP_ROLL OP_DROP',
        expected: 'OP_16 OP_ROLL OP_1ADD',
      },
      {
        name: 'updates an item deeper than OP_16 in place',
        asm: '11 OP_PICK OP_1SUB 12 OP_ROLL OP_DROP',
        expected: '11 OP_ROLL OP_1SUB',
      },
      {
        name: 'ignores OP_1NEGATE stack depth before OP_PICK',
        asm: 'OP_1NEGATE OP_PICK OP_1ADD OP_DROP',
        expected: 'OP_1NEGATE OP_PICK OP_1ADD OP_DROP',
      },
      {
        name: 'ignores negative hex stack depths before OP_PICK',
        asm: '82 OP_PICK OP_1ADD OP_1NEGATE OP_ROLL OP_DROP',
        expected: '82 OP_PICK OP_1ADD OP_1NEGATE OP_ROLL OP_DROP',
      },
      {
        name: 'ignores non-minimal stack depths before OP_PICK',
        asm: '0200 OP_PICK OP_1ADD OP_3 OP_ROLL OP_DROP',
        expected: '0200 OP_PICK OP_1ADD OP_3 OP_ROLL OP_DROP',
      },
      {
        name: 'ignores non-safe-integer stack depths before OP_PICK',
        asm: 'ffffffffffffff7f OP_PICK OP_1ADD OP_NIP',
        expected: 'ffffffffffffff7f OP_PICK OP_1ADD OP_NIP',
      },
      { name: 'moves an OP_NIP after a data push', asm: 'abcd OP_NIP', expected: 'OP_DROP abcd' },
      {
        name: 'moves an OP_NIP after an OP_PUSHDATA1 data push (>75 bytes)',
        asm: `${push76} OP_NIP`,
        expected: `OP_DROP ${push76}`,
      },
      { name: 'moves an OP_NIP after a number push', asm: 'OP_CAT OP_1NEGATE OP_NIP', expected: 'OP_2DROP OP_1NEGATE' },
    ];

    fixtures.forEach(({ name, asm, expected }) => {
      it(`${name} (${asm})`, () => {
        const optimised = scriptToAsm(optimiseAsm(asm).script);
        expect(optimised).toEqual(expected);
        expect(evaluate(optimised)).toEqual(evaluate(asm));
      });
    });
  });

  describe('debug information of an in-place increment/decrement', () => {
    const asm = 'OP_DUP OP_1ADD OP_NIP';
    const optimise = (sourceTags: SourceTagEntry[] = []): OptimiseBytecodeResult =>
      optimiseAsm(asm, { requires: [{ ip: 2, line: 1 }], sourceTags });

    it('keeps the source location of the kept opcode', () => {
      const result = optimise();
      expect(scriptToAsm(result.script)).toEqual('OP_1ADD');
      expect(result.locationData).toEqual(locations(asm).slice(1, 2));
    });

    it('keeps a final require directly after its condition', () => {
      expect(optimise().requires).toEqual([{ ip: 1, line: 1 }]);
    });

    it('ends a source tag at the last opcode it keeps', () => {
      const tag = { startIndex: 1, endIndex: 2, kind: SourceTagKind.FOR_UPDATE };
      expect(optimise([tag]).sourceTags).toEqual([{ ...tag, startIndex: 0, endIndex: 0 }]);
    });

    it('removes a source tag whose opcodes were all removed', () => {
      const tag = { startIndex: 2, endIndex: 2, kind: SourceTagKind.SCOPE_CLEANUP };
      expect(optimise([tag]).sourceTags).toEqual([]);
    });

    it('adjusts logs inside and after a multi-part match', () => {
      const multiPartAsm = 'OP_OVER OP_1ADD OP_ROT OP_DROP';
      const logs: LogEntry[] = [
        {
          ip: 4,
          line: 1,
          data: [{ type: 'int', stackIndex: 0, ip: 2 }, { type: 'int', stackIndex: 0, ip: 4 }, 'label'],
        },
      ];

      const result = optimiseAsm(multiPartAsm, { logs });
      expect(scriptToAsm(result.script)).toEqual('OP_SWAP OP_1ADD');
      expect(result.logs).toEqual([
        {
          ip: 2,
          line: 1,
          data: [
            { type: 'int', stackIndex: 0, ip: 0, transformations: 'OP_OVER OP_1ADD' },
            { type: 'int', stackIndex: 0, ip: 2 },
            'label',
          ],
        },
      ]);
    });
  });

  describe('removed metadata ranges', () => {
    const dummyFrame: DebugFrame = {
      name: 'helper',
      inputs: [],
      bytecode: '',
      sourceMap: '',
      logs: [],
      requires: [],
    };

    it('does not resurrect removed sourceTags or inlineRanges in subsequent passes (OP_SWAP OP_DUP OP_DROP OP_ADD)', () => {
      const result = optimiseAsm('OP_SWAP OP_DUP OP_DROP OP_ADD', {
        sourceTags: [{ startIndex: 1, endIndex: 2, kind: SourceTagKind.FOR_UPDATE }],
        inlineRanges: [{ startIp: 1, endIp: 2, frame: dummyFrame }],
      });

      expect(scriptToAsm(result.script)).toEqual('OP_ADD');
      expect(result.sourceTags).toEqual([]);
      expect(result.inlineRanges).toEqual([]);
    });

    it('does not resurrect a removed single-opcode inlineRange in subsequent passes (OP_EQUAL OP_SWAP OP_SWAP OP_VERIFY)', () => {
      const result = optimiseAsm('OP_EQUAL OP_SWAP OP_SWAP OP_VERIFY', {
        inlineRanges: [{ startIp: 1, endIp: 1, frame: dummyFrame }],
      });

      expect(scriptToAsm(result.script)).toEqual('OP_EQUALVERIFY');
      expect(result.inlineRanges).toEqual([]);
    });
  });
});

// Give every opcode its own source location, so that merged locations are distinguishable
function locations(asm: string): SingleLocationData[] {
  return asmToScript(asm).map((_, index) => ({
    location: { start: { line: 1, column: index }, end: { line: 1, column: index + 1 } },
    positionHint: PositionHint.START,
  }));
}

interface OptimiseAsmOptions {
  logs?: LogEntry[];
  requires?: RequireStatement[];
  sourceTags?: SourceTagEntry[];
  inlineRanges?: InlineRange[];
}

function optimiseAsm(asm: string, options: OptimiseAsmOptions = {}): OptimiseBytecodeResult {
  const { logs = [], requires = [], sourceTags = [], inlineRanges = [] } = options;
  return optimiseBytecode(asmToScript(asm), locations(asm), logs, requires, sourceTags, inlineRanges, 0);
}

const vm = createVirtualMachineBch2026(false);

// Evaluate the script on a stack of distinct numbers, so reading the wrong stack item changes the result
function evaluate(asm: string): object {
  const unlockingBytecode = flattenBinArray(range(1, 20).map((n) => encodeDataPush(bigIntToVmNumber(BigInt(n)))));
  const program = createTestAuthenticationProgramBch({
    lockingBytecode: asmToBytecode(asm),
    unlockingBytecode,
    valueSatoshis: 0n,
  });
  const { stack, alternateStack, error } = vm.evaluate(program);
  return { stack: stack.map(binToHex), alternateStack: alternateStack.map(binToHex), error };
}
