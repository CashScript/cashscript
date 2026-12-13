import { hexToBin } from '@bitauth/libauth';
import { encodeInt, Op, PositionHint, SingleLocationData, SourceTagKind } from '@cashscript/utils';
import { Location, Point } from '../../src/ast/Location.js';
import ScriptEmitter from '../../src/generation/ScriptEmitter.js';

const loc = (line: number = 1, positionHint: PositionHint = PositionHint.START): SingleLocationData => ({
  location: new Location(new Point(line, 0), new Point(line, 1)),
  positionHint,
});

describe('ScriptEmitter', () => {
  it('tracks stack effects for data pushes, arithmetic, and peeking opcodes', () => {
    const emitter = new ScriptEmitter();
    emitter.emit(encodeInt(1n), loc());
    emitter.emit(encodeInt(2n), loc());
    expect(emitter.stackDepth).toBe(2);

    emitter.emit(Op.OP_ADD, loc());
    expect(emitter.stackDepth).toBe(1);

    // Non-popping check preserves top slot
    emitter.emit(Op.OP_CHECKLOCKTIMEVERIFY, loc());
    expect(emitter.stackDepth).toBe(1);

    // OP_DUP peeks and pushes
    emitter.emit(Op.OP_DUP, loc());
    expect(emitter.stackDepth).toBe(2);
    emitter.emit(Op.OP_DROP, loc());

    emitter.emit([hexToBin('a914'), Op.OP_CAT, hexToBin('87'), Op.OP_CAT], loc());
    expect(emitter.stackDepth).toBe(1);
    emitter.assertFinalState(1);
  });

  it('preserves named slots through OP_SIZE, OP_SWAP, OP_NIP, and altstack transfers', () => {
    const emitter = new ScriptEmitter();
    emitter.pushToBottom('a');
    emitter.pushToBottom('b');

    // OP_SIZE peeks top without clobbering 'a'
    emitter.emit([Op.OP_SIZE, encodeInt(20n), Op.OP_EQUALVERIFY], loc());
    expect(emitter.getStackIndex('a')).toBe(0);
    expect(emitter.getStackIndex('b')).toBe(1);

    // OP_SWAP preserves names
    emitter.emit(Op.OP_SWAP, loc());
    expect(emitter.getStackIndex('b')).toBe(0);
    expect(emitter.getStackIndex('a')).toBe(1);

    // Altstack round-trip preserves names
    emitter.emit(Op.OP_TOALTSTACK, loc());
    expect(emitter.altStackDepth).toBe(1);
    expect(emitter.getStackIndex('a')).toBe(0);
    emitter.emit(Op.OP_FROMALTSTACK, loc());
    expect(emitter.altStackDepth).toBe(0);
    expect(emitter.getStackIndex('b')).toBe(0);
    expect(emitter.getStackIndex('a')).toBe(1);

    // OP_NIP removes index 1 ('a') and keeps 'b' at 0
    emitter.emit(Op.OP_NIP, loc());
    expect(emitter.getStackIndex('b')).toBe(0);
    expect(emitter.getStackIndex('a', true)).toBe(-1);
  });

  it('names multiple slots in tuple order, anonymises old slots, and throws on missing variables', () => {
    const emitter = new ScriptEmitter();
    emitter.emit([encodeInt(1n), encodeInt(2n)], loc());
    emitter.nameTopMultiple(['first', 'second']);

    expect(emitter.getStackIndex('second')).toBe(0);
    expect(emitter.getStackIndex('first')).toBe(1);

    emitter.anonymise('first');
    expect(emitter.getStackIndex('first', true)).toBe(-1);
    expect(() => emitter.getStackIndex('first')).toThrow(/does not exist on the stack/);
  });

  it('picks and rolls variables and reports instruction pointers with ipOffset', () => {
    const emitter = new ScriptEmitter(3);
    emitter.pushToBottom('a');
    emitter.pushToBottom('b');
    expect(emitter.nextIp).toBe(3);

    emitter.pick('b', loc());
    expect(emitter.stackDepth).toBe(3);
    expect(emitter.getStackIndex('b')).toBe(2);
    expect(emitter.nextIp).toBe(5);
    expect(emitter.lastIp).toBe(4);

    // roll emits index push at ip 5, OP_ROLL at ip 6, and returns ip 5
    const rolled = emitter.roll('b', loc());
    expect(rolled).toEqual({ stackIndex: 2, ip: 5 });
    expect(emitter.stackDepth).toBe(3);
    expect(emitter.getStackIndex('b', true)).toBe(-1);
    expect(emitter.lastIp).toBe(6);
  });

  it('emits opaque sequences with declared effects and rejects underflow atomically', () => {
    const emitter = new ScriptEmitter();
    emitter.emit([encodeInt(1n), encodeInt(2n)], loc());

    emitter.emitOpaque([encodeInt(0n), Op.OP_INVOKE], loc(), { pops: 2, pushes: 1 });
    expect(emitter.stackDepth).toBe(1);
    expect(emitter.output).toHaveLength(4);

    expect(() => emitter.emitOpaque([Op.OP_CHECKMULTISIG], loc(), { pops: 2, pushes: 1 })).toThrow(/stack underflow/);
    // Failed emitOpaque does not append partial opcodes
    expect(emitter.output).toHaveLength(4);
  });

  it('replaces named slots in-place at depths 1, 2, 3, and 4 while keeping altstack balanced', () => {
    for (const targetName of ['v0', 'v1', 'v2', 'v3']) {
      const emitter = new ScriptEmitter();
      emitter.pushToBottom('v0');
      emitter.pushToBottom('v1');
      emitter.pushToBottom('v2');
      emitter.pushToBottom('v3');

      const originalIndex = emitter.getStackIndex(targetName);
      emitter.emit(encodeInt(42n), loc());
      emitter.replace(targetName, loc());

      expect(emitter.stackDepth).toBe(4);
      expect(emitter.altStackDepth).toBe(0);
      expect(emitter.getStackIndex('v0')).toBe(0);
      expect(emitter.getStackIndex('v1')).toBe(1);
      expect(emitter.getStackIndex('v2')).toBe(2);
      expect(emitter.getStackIndex('v3')).toBe(3);
      expect(emitter.getStackIndex(targetName)).toBe(originalIndex);
    }

    const invalid = new ScriptEmitter();
    invalid.pushToBottom('x');
    expect(() => invalid.replace('x', loc())).toThrow(/cannot replace 'x' at stack index 0/);
  });

  it('rejects dynamic opcodes passed directly to emit() without mutating output', () => {
    const emitter = new ScriptEmitter();
    emitter.pushToBottom('a');
    emitter.emit(encodeInt(0n), loc());
    const lengthBefore = emitter.output.length;

    expect(() => emitter.emit(Op.OP_PICK, loc())).toThrow(/unsupported or dynamic opcode/);
    expect(() => emitter.emit(Op.OP_ROLL, loc())).toThrow(/unsupported or dynamic opcode/);
    expect(() => emitter.emit(Op.OP_INVOKE, loc())).toThrow(/unsupported or dynamic opcode/);
    expect(() => emitter.emit(Op.OP_CHECKMULTISIG, loc())).toThrow(/unsupported or dynamic opcode/);
    expect(emitter.output).toHaveLength(lengthBefore);
  });

  it('throws on stack underflow, altstack underflow, and out-of-bounds dropAt', () => {
    const emitter = new ScriptEmitter();
    expect(() => emitter.emit(Op.OP_DROP, loc())).toThrow(/stack underflow/);
    expect(() => emitter.emit(Op.OP_FROMALTSTACK, loc())).toThrow(/altstack underflow/);
    expect(() => emitter.dropAt(0, loc())).toThrow(/dropAt index 0 out of bounds/);
    expect(() => emitter.dropAt(-1, loc())).toThrow(/dropAt index -1 out of bounds/);
  });

  it('verifies balanced branches and catches malformed or mismatched branches', () => {
    const ok = new ScriptEmitter();
    ok.pushToBottom('x');
    ok.emit(Op.OP_IF, loc());
    ok.emit(encodeInt(1n), loc());
    ok.emit(Op.OP_ELSE, loc());
    ok.emit(encodeInt(2n), loc());
    ok.emit(Op.OP_ENDIF, loc());
    ok.assertFinalState(1);

    const badElse = new ScriptEmitter();
    badElse.pushToBottom('x');
    badElse.emit(Op.OP_IF, loc());
    badElse.emit(encodeInt(1n), loc());
    badElse.emit(Op.OP_ELSE, loc());
    expect(() => badElse.emit(Op.OP_ENDIF, loc())).toThrow(/mismatched stack depth at OP_ENDIF/);

    const badNoElse = new ScriptEmitter();
    badNoElse.pushToBottom('x');
    badNoElse.emit(Op.OP_IF, loc());
    badNoElse.emit(encodeInt(1n), loc());
    expect(() => badNoElse.emit(Op.OP_ENDIF, loc())).toThrow(/mismatched stack depth at OP_ENDIF/);

    const badAlt = new ScriptEmitter();
    badAlt.pushToBottom('x');
    badAlt.emit(Op.OP_IF, loc());
    badAlt.emit([encodeInt(1n), Op.OP_TOALTSTACK], loc());
    expect(() => badAlt.emit(Op.OP_ENDIF, loc())).toThrow(/mismatched stack depth at OP_ENDIF/);

    const orphan = new ScriptEmitter();
    expect(() => orphan.emit(Op.OP_ELSE, loc())).toThrow(/OP_ELSE without matching OP_IF/);
    expect(() => orphan.emit(Op.OP_ENDIF, loc())).toThrow(/OP_ENDIF without matching OP_IF/);

    const dupElse = new ScriptEmitter();
    dupElse.pushToBottom('x');
    dupElse.emit([Op.OP_IF, Op.OP_ELSE], loc());
    expect(() => dupElse.emit(Op.OP_ELSE, loc())).toThrow(/duplicate OP_ELSE/);
  });

  it('verifies balanced loops and catches leaked stack/altstack items or orphan OP_UNTIL', () => {
    const badMain = new ScriptEmitter();
    badMain.emit(Op.OP_BEGIN, loc());
    badMain.emit(encodeInt(1n), loc()); // leaked item
    badMain.emit(encodeInt(1n), loc()); // loop condition
    expect(() => badMain.emit(Op.OP_UNTIL, loc())).toThrow(/mismatched stack depth at OP_UNTIL/);

    const badAlt = new ScriptEmitter();
    badAlt.emit(Op.OP_BEGIN, loc());
    badAlt.emit(encodeInt(1n), loc());
    badAlt.emit(Op.OP_TOALTSTACK, loc()); // leaked alt item
    badAlt.emit(encodeInt(1n), loc()); // loop condition
    expect(() => badAlt.emit(Op.OP_UNTIL, loc())).toThrow(/mismatched stack depth at OP_UNTIL/);

    const orphan = new ScriptEmitter();
    orphan.emit(encodeInt(1n), loc());
    expect(() => orphan.emit(Op.OP_UNTIL, loc())).toThrow(/OP_UNTIL without matching OP_BEGIN/);
  });

  it('strips trailing OP_VERIFY, patches previous location, restores stack item, and guards invalid calls', () => {
    const emitter = new ScriptEmitter();
    const checkLoc = loc(1, PositionHint.END);
    const verifyLoc = loc(2, PositionHint.END);
    emitter.emit(encodeInt(1n), checkLoc);
    emitter.emit(Op.OP_VERIFY, verifyLoc);
    expect(emitter.stackDepth).toBe(0);

    emitter.stripTrailingVerify();
    expect(emitter.stackDepth).toBe(1);
    expect(emitter.output).toHaveLength(1);
    expect(emitter.locationData).toEqual([verifyLoc]);

    expect(() => emitter.stripTrailingVerify()).toThrow(/stripTrailingVerify/);

    const onlyVerify = new ScriptEmitter();
    onlyVerify.pushToBottom('x');
    onlyVerify.emit(Op.OP_VERIFY, verifyLoc);
    expect(() => onlyVerify.stripTrailingVerify()).toThrow(/stripTrailingVerify/);
  });

  it('records source tags, cleans up scoped variables, and rejects scopes that underflow', () => {
    const emitter = new ScriptEmitter();
    emitter.pushToBottom('outer');

    emitter.scoped(loc(5, PositionHint.END), () => {
      emitter.emit(encodeInt(10n), loc(2));
      emitter.nameTop('inner');
      expect(emitter.stackDepth).toBe(2);
    });

    expect(emitter.stackDepth).toBe(1);
    expect(emitter.getStackIndex('outer')).toBe(0);
    expect(emitter.sourceTags).toEqual([{ startIndex: 1, endIndex: 3, kind: SourceTagKind.SCOPE_CLEANUP }]);

    // Empty tagged block records nothing
    emitter.tagged(SourceTagKind.FOR_UPDATE, () => {});
    expect(emitter.sourceTags).toHaveLength(1);

    expect(() =>
      emitter.scoped(loc(6, PositionHint.END), () => {
        emitter.emit(Op.OP_DROP, loc());
      }),
    ).toThrow(/scope consumed 1 more stack items than it produced/);
  });

  it('catches unclosed blocks, non-empty altstack, or wrong final depth in assertFinalState', () => {
    const unclosedIf = new ScriptEmitter();
    unclosedIf.emit(encodeInt(1n), loc());
    unclosedIf.emit(Op.OP_IF, loc());
    expect(() => unclosedIf.assertFinalState(0)).toThrow(/unclosed OP_IF/);

    const unclosedLoop = new ScriptEmitter();
    unclosedLoop.emit(Op.OP_BEGIN, loc());
    expect(() => unclosedLoop.assertFinalState(0)).toThrow(/unclosed OP_BEGIN/);

    const nonEmptyAlt = new ScriptEmitter();
    nonEmptyAlt.emit([encodeInt(1n), Op.OP_TOALTSTACK], loc());
    expect(() => nonEmptyAlt.assertFinalState(0)).toThrow(/altstack not empty/);

    const wrongDepth = new ScriptEmitter();
    wrongDepth.emit(encodeInt(1n), loc());
    expect(() => wrongDepth.assertFinalState(2)).toThrow(/expected stack depth 2, got 1/);
  });
});
