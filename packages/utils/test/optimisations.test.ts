import { binToHex, createVirtualMachineBch2026, encodeDataPush } from '@bitauth/libauth';
import {
  asmToBytecode,
  asmToScript,
  optimiseBytecode,
  PositionHint,
  scriptToAsm,
  type ProofObligation,
} from '../src/index.js';
import { optimisationReplacements } from '../src/optimisations.js';

const vm = createVirtualMachineBch2026(false);

// These rules skip a check: OP_CAT fails on results over 10,000 bytes, OP_NOT fails on numbers that are not minimally encoded
const RULES_THAT_SKIP_A_CHECK = [
  'OP_CAT OP_DROP',
  'OP_NOT OP_IF',
  'OP_NOT OP_NOTIF',
  'OP_NOT OP_NOT OP_UNTIL',
  'OP_NOT OP_NOT OP_VERIFY',
];

// These rules replace an opcode and OP_VERIFY by its combined version, and only succeed with a valid signature
const RULES_THAT_NEED_A_SIGNATURE = ['OP_CHECKSIG OP_VERIFY', 'OP_CHECKDATASIG OP_VERIFY'];

const STACK_DEPTH = 20;
const STACKS_PER_RULE = 50;

const SMALL_NUMBERS = ['OP_0', 'OP_1', 'OP_2', 'OP_3', 'OP_1NEGATE'];
const NUMBERS = ['OP_5', 'OP_16', '11', '7f', '8000', '8080', 'e803', '000000000000008000'];
const NOT_MINIMAL_NUMBERS = ['00', '80', '0000', '0100', '000080'];
const BYTES = ['01020304', 'ab'.repeat(20), 'cd'.repeat(33), 'OP_0 7017 OP_NUM2BIN']; // the last one is 6,000 bytes
const ITEM_KINDS = [SMALL_NUMBERS, NUMBERS, NOT_MINIMAL_NUMBERS, BYTES, [...SMALL_NUMBERS, ...NUMBERS, ...BYTES]];

describe('optimisationReplacements', () => {
  describe('both sides of every rule do the same on the VM', () => {
    it.each(optimisationReplacements)('%s => %s', (pattern, replacement) => {
      const results = randomStacks(pattern).map((stack) => ({
        before: run(completeControlFlow(pattern), stack),
        after: run(completeControlFlow(replacement), stack),
      }));

      // A rule that is never executed successfully would not be tested at all
      const isExecuted = results.some(({ before }) => before !== 'failed');
      expect(isExecuted).toBe(!RULES_THAT_NEED_A_SIGNATURE.includes(pattern));

      const differences = results.filter(({ before, after }) => before !== after);
      if (RULES_THAT_SKIP_A_CHECK.includes(pattern)) {
        expect(differences.length).toBeGreaterThan(0);
        expect(differences.every(({ before }) => before === 'failed')).toBe(true);
      } else {
        expect(differences).toEqual([]);
      }
    });
  });

  it('keeps proof obligations on the same stack item', () => {
    const stack = Array.from({ length: STACK_DEPTH }, (_, i) => (32 + i).toString(16));

    const outcomes = optimisationReplacements.flatMap(([pattern]) => {
      const tokens = pattern.split(' ');
      return tokens.slice(1).flatMap((_, i) => {
        const ip = i + 1;
        const stackBefore = finalStack(tokens.slice(0, ip).join(' '), stack);
        if (!stackBefore) return [];

        return [0, 1, 2, 3].map((stackIndex) => {
          const { asm, obligation } = optimiseWithObligation(pattern, ip, stackIndex);
          if (obligation.stackIndex === -1) return 'unknown';

          const stackAfter = finalStack(asm.split(' ').slice(0, obligation.ip).join(' '), stack);
          return stackAfter?.at(-1 - obligation.stackIndex) === stackBefore.at(-1 - stackIndex)
            ? 'same'
            : `wrong: ${pattern}`;
        });
      });
    });

    expect(outcomes.filter((outcome) => outcome.startsWith('wrong'))).toEqual([]);
    expect(outcomes.filter((outcome) => outcome === 'same').length).toBeGreaterThan(200);
  });
});

function optimiseWithObligation(asm: string, ip: number, stackIndex: number): { asm: string; obligation: ProofObligation } {
  const script = asmToScript(asm);
  const location = {
    location: { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } },
    positionHint: PositionHint.START,
  };
  const obligation = { ip, stackIndex, type: 'S', kind: 'exactLength', bytes: 4, line: 1, column: 0 } as const;

  const result = optimiseBytecode(
    script,
    script.map(() => location),
    [],
    [],
    [],
    [],
    0,
    undefined,
    [obligation],
  );
  return { asm: scriptToAsm(result.script), obligation: result.proofObligations[0] };
}

// Some rules start or end halfway through a branch or loop, which has to be completed before it can be executed
function completeControlFlow(asm: string): string {
  const tokens = asm.split(' ');
  if (tokens.includes('OP_UNTIL')) return `OP_BEGIN ${asm}`;
  if (tokens.includes('OP_IF') || tokens.includes('OP_NOTIF')) return `${asm} OP_1 OP_ELSE OP_2 OP_ENDIF`;
  return asm;
}

// Every stack uses only a few different items, so that comparisons regularly succeed
function randomStacks(seed: string): string[][] {
  const random = createRandom(seed);
  const pick = <T>(items: T[]): T => items[random(items.length)];

  return Array.from({ length: STACKS_PER_RULE }, () => {
    const kind = pick(ITEM_KINDS);
    const items = [pick(kind), pick(kind), pick(random(4) === 0 ? pick(ITEM_KINDS) : kind)];
    return Array.from({ length: STACK_DEPTH }, () => pick(items));
  });
}

// A fixed seed per rule makes failures reproducible
function createRandom(seed: string): (max: number) => number {
  let state = [...seed].reduce((hash, character) => (hash * 31 + character.charCodeAt(0)) >>> 0, 7);
  return (max) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * max);
  };
}

function run(asm: string, stack: string[]): string {
  return finalStack(asm, stack)?.join(' ') ?? 'failed';
}

// Returns the alt stack followed by the stack, or undefined if the script fails
function finalStack(asm: string, stack: string[]): string[] | undefined {
  // The size of the unlocking bytecode determines how much computation is allowed
  const unlockingBytecode = encodeDataPush(new Uint8Array(8000));
  const lockingBytecode = asmToBytecode(['OP_DROP', ...stack, asm].join(' ').trim());

  const state = vm.evaluate({
    inputIndex: 0,
    sourceOutputs: [{ lockingBytecode, valueSatoshis: 10_000n }],
    transaction: {
      version: 2,
      locktime: 0,
      inputs: [{ outpointIndex: 0, outpointTransactionHash: new Uint8Array(32), sequenceNumber: 0, unlockingBytecode }],
      outputs: [{ lockingBytecode: Uint8Array.of(0x6a), valueSatoshis: 0n }],
    },
  });

  // Leaving more than one item on the stack is an error in a transaction, but expected here
  if (!state.error?.includes('unexpected number of items on the stack')) return undefined;
  return [...state.alternateStack, new Uint8Array(), ...state.stack].map((item) => binToHex(item));
}
