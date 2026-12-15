import {
  encodeInt,
  FullLocationData,
  Op,
  OpOrData,
  Script,
  SingleLocationData,
  SourceTagEntry,
  SourceTagKind,
} from '@cashscript/utils';

const ANONYMOUS_VALUE = '(value)';

interface StackEffect {
  pops: number;
  pushes: number;
  minDepth?: number;
}

interface BranchFrame {
  entryStack: string[];
  entryAltStack: string[];
  thenStackDepth?: number;
  thenAltStackDepth?: number;
}

interface LoopFrame {
  stackDepth: number;
  altStackDepth: number;
}

const opEffects = (ops: Op[], effect: StackEffect): Array<[Op, StackEffect]> => ops.map((op) => [op, effect]);

const STACK_EFFECTS = new Map<Op, StackEffect>([
  // 0 -> 1 (nullary pushes)
  ...opEffects(
    [
      Op.OP_0,
      Op.OP_1NEGATE,
      Op.OP_1,
      Op.OP_INPUTINDEX,
      Op.OP_ACTIVEBYTECODE,
      Op.OP_TXINPUTCOUNT,
      Op.OP_TXOUTPUTCOUNT,
      Op.OP_TXVERSION,
      Op.OP_TXLOCKTIME,
    ],
    { pops: 0, pushes: 1 },
  ),
  // 1 -> 0 (unary consumers)
  ...opEffects([Op.OP_DROP, Op.OP_VERIFY], { pops: 1, pushes: 0 }),
  // 1 -> 1 peek (non-popping checks)
  ...opEffects([Op.OP_CHECKLOCKTIMEVERIFY, Op.OP_CHECKSEQUENCEVERIFY], { pops: 0, pushes: 0, minDepth: 1 }),
  // 1 -> 2 peek (keeps top slot intact and pushes a new value on top)
  ...opEffects([Op.OP_DUP, Op.OP_SIZE], { pops: 0, pushes: 1, minDepth: 1 }),
  // 1 -> 1 (unary ops)
  ...opEffects(
    [
      Op.OP_NOT,
      Op.OP_NEGATE,
      Op.OP_INVERT,
      Op.OP_REVERSEBYTES,
      Op.OP_0NOTEQUAL,
      Op.OP_BIN2NUM,
      Op.OP_ABS,
      Op.OP_RIPEMD160,
      Op.OP_SHA1,
      Op.OP_SHA256,
      Op.OP_HASH160,
      Op.OP_HASH256,
      Op.OP_UTXOVALUE,
      Op.OP_UTXOBYTECODE,
      Op.OP_OUTPOINTTXHASH,
      Op.OP_OUTPOINTINDEX,
      Op.OP_INPUTBYTECODE,
      Op.OP_INPUTSEQUENCENUMBER,
      Op.OP_OUTPUTVALUE,
      Op.OP_OUTPUTBYTECODE,
      Op.OP_UTXOTOKENCATEGORY,
      Op.OP_UTXOTOKENCOMMITMENT,
      Op.OP_UTXOTOKENAMOUNT,
      Op.OP_OUTPUTTOKENCATEGORY,
      Op.OP_OUTPUTTOKENCOMMITMENT,
      Op.OP_OUTPUTTOKENAMOUNT,
    ],
    { pops: 1, pushes: 1 },
  ),
  // 2 -> 1 (binary ops)
  ...opEffects(
    [
      Op.OP_ADD,
      Op.OP_SUB,
      Op.OP_MUL,
      Op.OP_DIV,
      Op.OP_MOD,
      Op.OP_CAT,
      Op.OP_LSHIFTBIN,
      Op.OP_RSHIFTBIN,
      Op.OP_LSHIFTNUM,
      Op.OP_RSHIFTNUM,
      Op.OP_AND,
      Op.OP_OR,
      Op.OP_XOR,
      Op.OP_LESSTHAN,
      Op.OP_LESSTHANOREQUAL,
      Op.OP_GREATERTHAN,
      Op.OP_GREATERTHANOREQUAL,
      Op.OP_EQUAL,
      Op.OP_NUMEQUAL,
      Op.OP_NUMNOTEQUAL,
      Op.OP_BOOLAND,
      Op.OP_BOOLOR,
      Op.OP_MIN,
      Op.OP_MAX,
      Op.OP_NUM2BIN,
      Op.OP_CHECKSIG,
    ],
    { pops: 2, pushes: 1 },
  ),
  // 2 -> 0 (binary consumers)
  ...opEffects([Op.OP_EQUALVERIFY, Op.OP_DEFINE], { pops: 2, pushes: 0 }),
  // 2 -> 2
  [Op.OP_SPLIT, { pops: 2, pushes: 2 }],
  // 3 -> 1
  ...opEffects([Op.OP_WITHIN, Op.OP_CHECKDATASIG], { pops: 3, pushes: 1 }),
]);

export default class ScriptEmitter {
  output: Script = [];
  locationData: FullLocationData = [];
  sourceTags: SourceTagEntry[] = [];

  // Top of stack is at index 0 to match Bitcoin Cash OP_PICK / OP_ROLL indexing
  private stack: string[] = [];
  private altStack: string[] = [];
  private branchStack: BranchFrame[] = [];
  private loopStack: LoopFrame[] = [];

  constructor(readonly ipOffset: number = 0) {}

  get stackDepth(): number {
    return this.stack.length;
  }

  get altStackDepth(): number {
    return this.altStack.length;
  }

  get lastOp(): OpOrData | undefined {
    return this.output.at(-1);
  }

  get nextIp(): number {
    return this.output.length + this.ipOffset;
  }

  get lastIp(): number {
    return this.output.length + this.ipOffset - 1;
  }

  emit(opOrOps: OpOrData | OpOrData[], locationData: SingleLocationData): void {
    const ops = Array.isArray(opOrOps) ? opOrOps : [opOrOps];
    for (const op of ops) {
      this.applyEffect(op);
      this.appendRaw(op, locationData);
    }
  }

  emitOpaque(ops: OpOrData[], locationData: SingleLocationData, effect: { pops: number; pushes: number }): void {
    this.popMainMultiple(effect.pops);
    this.pushMainMultiple(effect.pushes);
    for (const op of ops) {
      this.appendRaw(op, locationData);
    }
  }

  stripTrailingVerify(): void {
    if (this.output.length < 2 || this.output.at(-1) !== Op.OP_VERIFY) {
      throw new Error('Internal error: stripTrailingVerify called without a preceding op and trailing OP_VERIFY');
    }

    this.output.pop();
    const verifyLocation = this.locationData.pop()!;

    // Replace the location of the final check (e.g. `x == 1`) with the full require statement's location
    // (`require(x == 1)`), since the check now implicitly performs the final verification
    this.locationData[this.locationData.length - 1] = verifyLocation;

    // Restore the verification value that OP_VERIFY had popped
    this.pushMain();
  }

  // Records an input that is already present on the VM stack before execution (no opcode emitted)
  pushToBottom(name: string): void {
    this.stack.push(name);
  }

  nameTop(name: string): void {
    this.requireDepth(1);
    this.stack[0] = name;
  }

  // Names the top N slots where names[0] is deepest and names[N-1] is on top
  nameTopMultiple(names: string[]): void {
    this.requireDepth(names.length);
    for (let i = 0; i < names.length; i += 1) {
      this.stack[names.length - 1 - i] = names[i];
    }
  }

  // Marks an older slot of a reassigned variable as anonymous so subsequent reads resolve to the new top slot
  anonymise(name: string): void {
    const index = this.getStackIndex(name, true);
    if (index !== -1) this.stack[index] = ANONYMOUS_VALUE;
  }

  getStackIndex(name: string, canBeUndefined?: boolean): number {
    const index = this.stack.indexOf(name);
    if (index === -1 && !canBeUndefined) {
      throw new Error(`Expected variable '${name}' does not exist on the stack`);
    }
    return index;
  }

  pick(name: string, locationData: SingleLocationData): void {
    const stackIndex = this.getStackIndex(name);
    this.appendRaw(encodeInt(BigInt(stackIndex)), locationData);
    this.appendRaw(Op.OP_PICK, locationData);
    this.pushMain();
  }

  roll(name: string, locationData: SingleLocationData): { stackIndex: number; ip: number } {
    const stackIndex = this.getStackIndex(name);
    this.appendRaw(encodeInt(BigInt(stackIndex)), locationData);
    const ip = this.lastIp;
    this.appendRaw(Op.OP_ROLL, locationData);
    this.stack.splice(stackIndex, 1);
    this.pushMain();
    return { stackIndex, ip };
  }

  dropAt(index: number, locationData: SingleLocationData): void {
    if (index < 0 || index >= this.stack.length) {
      throw new Error(`Internal error: dropAt index ${index} out of bounds for stack depth ${this.stack.length}`);
    }
    this.appendRaw(encodeInt(BigInt(index)), locationData);
    this.appendRaw(Op.OP_ROLL, locationData);
    this.appendRaw(Op.OP_DROP, locationData);
    this.stack.splice(index, 1);
  }

  dropByName(name: string, locationData: SingleLocationData): void {
    this.dropAt(this.getStackIndex(name), locationData);
  }

  // Drops `dropCount` items directly below the top `keepCount` items, preserving the order of the kept items
  dropBelowTop(keepCount: number, dropCount: number, locationData: SingleLocationData): void {
    this.tagged(SourceTagKind.SCOPE_CLEANUP, () => {
      // Note that for keepCount = 1 this optimises to OP_NIP, and for keepCount = 0 to OP_DROP
      for (let i = 0; i < dropCount; i += 1) {
        this.dropAt(keepCount, locationData);
      }
    });
  }

  // Moves the value on top of the stack into `name`'s existing slot in-place (see thesis for algorithm)
  replace(name: string, locationData: SingleLocationData): void {
    const index = this.getStackIndex(name);
    if (index < 1) {
      throw new Error(`Internal error: cannot replace '${name}' at stack index ${index}`);
    }

    this.dropAt(index, locationData);
    this.nameTop(name);

    for (let i = 0; i < index - 1; i += 1) {
      this.emit(Op.OP_SWAP, locationData);
      if (i < index - 2) {
        this.emit(Op.OP_TOALTSTACK, locationData);
      }
    }
    for (let i = 0; i < index - 2; i += 1) {
      this.emit(Op.OP_FROMALTSTACK, locationData);
    }
  }

  tagged(kind: SourceTagKind, fn: () => void): void {
    const startIndex = this.output.length;
    fn();
    if (this.output.length > startIndex) {
      this.sourceTags.push({ startIndex, endIndex: this.output.length - 1, kind });
    }
  }

  // Runs `fn` and drops any items it left on top of the pre-scope stack
  scoped(cleanupLocation: SingleLocationData, fn: () => void): void {
    const depthBefore = this.stack.length;
    fn();
    const added = this.stack.length - depthBefore;
    if (added < 0) {
      throw new Error(`Internal error: scope consumed ${-added} more stack items than it produced`);
    }
    this.dropBelowTop(0, added, cleanupLocation);
  }

  assertFinalState(expectedStackDepth: number): void {
    if (this.branchStack.length !== 0) {
      throw new Error(`Internal error: ${this.branchStack.length} unclosed OP_IF block(s)`);
    }
    if (this.loopStack.length !== 0) {
      throw new Error(`Internal error: ${this.loopStack.length} unclosed OP_BEGIN block(s)`);
    }
    if (this.altStack.length !== 0) {
      throw new Error(`Internal error: altstack not empty (depth ${this.altStack.length})`);
    }
    if (this.stack.length !== expectedStackDepth) {
      throw new Error(`Internal error: expected stack depth ${expectedStackDepth}, got ${this.stack.length}`);
    }
  }

  private appendRaw(op: OpOrData, locationData: SingleLocationData): void {
    this.output.push(op);
    this.locationData.push(locationData);
  }

  private applyEffect(op: OpOrData): void {
    if (op instanceof Uint8Array) {
      this.pushMain();
      return;
    }

    switch (op) {
      case Op.OP_NIP:
        this.requireDepth(2);
        this.stack.splice(1, 1);
        return;
      case Op.OP_SWAP:
        this.requireDepth(2);
        [this.stack[0], this.stack[1]] = [this.stack[1], this.stack[0]];
        return;
      case Op.OP_TOALTSTACK:
        this.pushAlt(this.popMain());
        return;
      case Op.OP_FROMALTSTACK:
        this.pushMain(this.popAlt());
        return;
      case Op.OP_IF:
      case Op.OP_NOTIF:
        this.handleIf();
        return;
      case Op.OP_ELSE:
        this.handleElse();
        return;
      case Op.OP_ENDIF:
        this.handleEndIf();
        return;
      case Op.OP_BEGIN:
        this.handleBegin();
        return;
      case Op.OP_UNTIL:
        this.handleUntil();
        return;
      default: {
        const effect = STACK_EFFECTS.get(op);
        if (!effect) {
          throw new Error(`Internal error: unsupported or dynamic opcode 0x${op.toString(16)} passed to emit()`);
        }
        if (effect.minDepth !== undefined) {
          this.requireDepth(effect.minDepth);
        }
        this.popMainMultiple(effect.pops);
        this.pushMainMultiple(effect.pushes);
      }
    }
  }

  private handleIf(): void {
    this.popMain();
    this.branchStack.push({ entryStack: [...this.stack], entryAltStack: [...this.altStack] });
  }

  private handleElse(): void {
    const branch = this.branchStack.at(-1);
    if (!branch) {
      throw new Error('Internal error: OP_ELSE without matching OP_IF');
    }
    if (branch.thenStackDepth !== undefined) {
      throw new Error('Internal error: duplicate OP_ELSE in same branch');
    }
    branch.thenStackDepth = this.stack.length;
    branch.thenAltStackDepth = this.altStack.length;
    this.stack = [...branch.entryStack];
    this.altStack = [...branch.entryAltStack];
  }

  private handleEndIf(): void {
    const branch = this.branchStack.pop();
    if (!branch) {
      throw new Error('Internal error: OP_ENDIF without matching OP_IF');
    }
    const expectedStackDepth = branch.thenStackDepth ?? branch.entryStack.length;
    const expectedAltDepth = branch.thenAltStackDepth ?? branch.entryAltStack.length;
    if (this.stack.length !== expectedStackDepth || this.altStack.length !== expectedAltDepth) {
      throw new Error(
        `Internal error: mismatched stack depth at OP_ENDIF (expected ${expectedStackDepth}/${expectedAltDepth}, got ${this.stack.length}/${this.altStack.length})`,
      );
    }
  }

  private handleBegin(): void {
    this.loopStack.push({ stackDepth: this.stack.length, altStackDepth: this.altStack.length });
  }

  private handleUntil(): void {
    this.popMain();
    const loop = this.loopStack.pop();
    if (!loop) {
      throw new Error('Internal error: OP_UNTIL without matching OP_BEGIN');
    }
    if (this.stack.length !== loop.stackDepth || this.altStack.length !== loop.altStackDepth) {
      throw new Error(
        `Internal error: mismatched stack depth at OP_UNTIL (expected ${loop.stackDepth}/${loop.altStackDepth}, got ${this.stack.length}/${this.altStack.length})`,
      );
    }
  }

  private requireDepth(minDepth: number): void {
    if (this.stack.length < minDepth) {
      throw new Error(`Internal error: stack underflow (need ${minDepth}, have ${this.stack.length})`);
    }
  }

  private pushMain(value: string = ANONYMOUS_VALUE): void {
    this.stack.unshift(value);
  }

  private pushMainMultiple(count: number): void {
    for (let i = 0; i < count; i += 1) {
      this.pushMain();
    }
  }

  private popMain(): string {
    this.requireDepth(1);
    return this.stack.shift()!;
  }

  private popMainMultiple(count: number): void {
    this.requireDepth(count);
    for (let i = 0; i < count; i += 1) {
      this.stack.shift();
    }
  }

  private pushAlt(value: string): void {
    this.altStack.unshift(value);
  }

  private popAlt(): string {
    if (this.altStack.length === 0) {
      throw new Error('Internal error: altstack underflow');
    }
    return this.altStack.shift()!;
  }
}
