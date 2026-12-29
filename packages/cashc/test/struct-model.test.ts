// Compiles random struct contracts and compares what the VM does with a model that is independent of the compiler.
// The model keeps every struct as a plain object with the hex value of each field.
import { createVirtualMachineBch2026, encodeDataPush, flattenBinArray, hexToBin, sha256 } from '@bitauth/libauth';
import { asmToScript, encodeInt, Op, scriptToBytecode } from '@cashscript/utils';
import { compileString } from '../src/index.js';

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
const PROGRAMS_PER_SEED = 40;
const SPENDS_PER_PROGRAM = 6;
const PUBKEY = '02'.repeat(33);

type FieldKind = 'bytes' | 'int' | 'uint' | 'pubkey' | 'struct';
interface Field {
  name: string;
  kind: FieldKind;
  type: string;
  size?: number; // undefined for the dynamic tail
  struct?: Struct;
}
interface Struct {
  name: string;
  fields: Field[];
}
type Value = string | StructValue;
interface StructValue {
  [field: string]: Value;
}
interface State {
  state: StructValue;
  copies: Record<string, StructValue>; // struct variables that are never reassigned
  key: string;
  n: bigint;
  choice: bigint;
  total: bigint;
}
interface Expression {
  source: string;
  evaluate: (env: State) => Value;
}
interface Statement {
  source: string;
  execute: (env: State) => void;
}

// Thrown when the contract has to reject: a number that does not fit or a key of the wrong length
class ModelRejects extends Error {}

class Random {
  constructor(private seed: number) {}

  // mulberry32
  next(): number {
    this.seed = (this.seed + 0x6d2b79f5) | 0;
    let t = Math.imul(this.seed ^ (this.seed >>> 15), 1 | this.seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  below = (limit: number): number => Math.floor(this.next() * limit);
  chance = (probability: number): boolean => this.next() < probability;
  pick = <T>(items: readonly T[]): T => items[this.below(items.length)];
  hex = (bytes: number): string =>
    Array.from({ length: bytes }, () => this.pick(['00', '80', 'ff', '7f', '01', '2a'])).join('');
  subset = <T>(items: readonly T[]): T[] => {
    const selected = items.filter(() => this.chance(0.5));
    return selected.length > 0 ? selected : [this.pick(items)];
  };
  shuffle = <T>(items: readonly T[]): T[] => {
    const keyed = items.map((item) => ({ item, key: this.next() }));
    return keyed.sort((a, b) => a.key - b.key).map(({ item }) => item);
  };
}

// ---- model of the struct layout

const fixedSizeOf = (struct: Struct): number => struct.fields.reduce((total, { size }) => total + (size ?? 0), 0);

const parse = (struct: Struct, hex: string): StructValue => {
  let offset = 0;
  const entries = struct.fields.map((field) => {
    const end = field.size === undefined ? hex.length : offset + 2 * field.size;
    const value = hex.slice(offset, end);
    offset = end;
    return [field.name, field.struct ? parse(field.struct, value) : value];
  });
  return Object.fromEntries(entries) as StructValue;
};

const serialise = (struct: Struct, value: StructValue): string =>
  struct.fields
    .map(({ name, struct: nested }) => (nested ? serialise(nested, value[name] as StructValue) : value[name]))
    .join('');

const encodeNumber = ({ kind, size }: Field, value: bigint): string => {
  const signBit = 1n << BigInt(8 * size! - 1);
  const magnitude = value < 0n ? -value : value;
  const fits = kind === 'uint' ? value >= 0n && value < 2n * signBit : magnitude < signBit;
  if (!fits) throw new ModelRejects();

  const bigEndian = (value < 0n ? magnitude | signBit : magnitude).toString(16).padStart(2 * size!, '0');
  return bigEndian.match(/../g)!.reverse().join('');
};

const decodeNumber = ({ kind, size }: Field, hex: string): bigint => {
  const raw = BigInt(`0x${hex.match(/../g)!.reverse().join('')}`);
  const signBit = 1n << BigInt(8 * size! - 1);
  return kind === 'int' && raw >= signBit ? signBit - raw : raw;
};

const isNumber = ({ kind }: Field): boolean => kind === 'int' || kind === 'uint';

// ---- random programs, with the source and the expected behaviour next to each other

class ProgramGenerator {
  private variableCount = 0;
  private source = 'o'; // the struct variable that is read

  constructor(private random: Random) {}

  struct(name: string, depth: number, hasTail: boolean): Struct {
    const kinds: FieldKind[] = ['bytes', 'int', 'uint', 'pubkey', ...(depth > 0 ? (['struct', 'struct'] as const) : [])];
    const fields = Array.from({ length: 1 + this.random.below(6) }, (_, i): Field => {
      const kind = this.random.pick(kinds);
      const fieldName = `${name.toLowerCase()}${i}`;
      if (kind === 'pubkey') return { name: fieldName, kind, type: 'pubkey', size: 33 };
      if (kind === 'struct') {
        const struct = this.struct(`${name}N${i}`, depth - 1, false);
        return { name: fieldName, kind, type: struct.name, size: fixedSizeOf(struct), struct };
      }
      const size = 1 + this.random.below(kind === 'bytes' ? 5 : 8);
      return { name: fieldName, kind, type: kind === 'bytes' ? `bytes${size}` : `${kind}${8 * size}`, size };
    });
    if (hasTail) fields.push({ name: 'tail', kind: 'bytes', type: 'bytes' });
    return { name, fields };
  }

  block(struct: Struct, depth: number): Statement {
    const statements = Array.from({ length: 1 + this.random.below(2) }, () => this.statement(struct, depth));
    return {
      source: statements.map(({ source }) => source).join(' '),
      execute: (env) => statements.forEach(({ execute }) => execute(env)),
    };
  }

  private statement(struct: Struct, depth: number): Statement {
    const simple = [() => this.assignUpdate(struct), () => this.assignLiteral(struct)];
    const nested = [
      () => this.branch(struct, depth),
      () => this.loop(struct, depth),
      () => this.destructure(struct),
      () => this.copy(struct, depth),
      () => this.copy(struct, depth),
    ];
    return this.random.pick(depth > 0 ? [...simple, ...nested] : simple)();
  }

  private assignUpdate(struct: Struct): Statement {
    return assignState(this.update(struct, []));
  }

  private assignLiteral(struct: Struct): Statement {
    return assignState(this.literal(struct, []));
  }

  private branch(struct: Struct, depth: number): Statement {
    const [first, second] = [this.block(struct, depth - 1), this.block(struct, depth - 1)];
    const value = this.random.below(3);
    return {
      source: `if (choice == ${value}) { ${first.source} } else { ${second.source} }`,
      execute: (env) => (env.choice === BigInt(value) ? first : second).execute(env),
    };
  }

  private loop(struct: Struct, depth: number): Statement {
    const body = this.block(struct, depth - 1);
    const count = 1 + this.random.below(2);
    const i = this.variable();
    return {
      source: `for (int ${i} = 0; ${i} < ${count}; ${i}++) { ${body.source} }`,
      execute: (env) => Array.from({ length: count }).forEach(() => body.execute(env)),
    };
  }

  // `o` is reassigned everywhere, so this adds struct variables that keep their value while `o` changes
  private copy(struct: Struct, depth: number): Statement {
    const [outerSource, variable] = [this.source, this.variable()];
    this.source = variable;
    const body = this.block(struct, depth - 1);
    const checkedFields = this.random.chance(0.5) ? this.random.subset(struct.fields) : [];
    const checks = checkedFields.map(({ name }) => `require(${variable}.${name} == ${outerSource}.${name});`);
    const useAsWhole = this.random.chance(0.2) ? `require(bytes(${variable}).length < 1000);` : '';
    const log = this.random.chance(0.3) ? `console.log(${variable});` : '';
    this.source = outerSource;
    return {
      source: `${struct.name} ${variable} = ${outerSource}; ${checks.join(' ')} ${useAsWhole} ${body.source} ${log}`,
      execute: (env) => {
        env.copies[variable] = read(env, outerSource, []) as StructValue;
        body.execute(env);
      },
    };
  }

  private destructure(struct: Struct): Statement {
    const { source } = this;
    const selected = this.random.subset(struct.fields).map((field) => ({ field, variable: this.variable() }));
    const numbers = selected.filter(({ field }) => isNumber(field));
    const others = struct.fields.filter((field) => !selected.some((target) => target.field === field));
    const unused = others.filter(() => this.random.chance(0.5));
    const targets = this.random.shuffle([
      ...selected.map(({ field, variable }) => `${field.name}: ${variable}`),
      ...unused.map((field) => `${field.name}: unused ${this.variable()}`),
    ]);
    const checks = selected.map(({ field, variable }) => `require(${variable} == ${source}.${field.name});`);
    const sums = numbers.map(({ variable }) => `total = total + ${variable};`);
    return {
      source: `${struct.name} { ${targets.join(', ')} } = ${source}; ${checks.join(' ')} ${sums.join(' ')}`,
      execute: (env) => {
        numbers.forEach(({ field }) => (env.total += decodeNumber(field, read(env, source, [field.name]) as string)));
      },
    };
  }

  private variable(): string {
    this.variableCount += 1;
    return `v${this.variableCount}`;
  }

  private update(struct: Struct, path: string[]): Expression {
    const { source } = this;
    const updates = this.random.shuffle(this.fieldValues(this.random.subset(struct.fields), path));
    return {
      source: `${[source, ...path].join('.')}.with({ ${fieldList(updates)} })`,
      evaluate: (env) => ({ ...(read(env, source, path) as StructValue), ...evaluateFields(updates, env) }),
    };
  }

  private literal(struct: Struct, path: string[]): Expression {
    const values = this.random.shuffle(this.fieldValues(struct.fields, path));
    return { source: `${struct.name}({ ${fieldList(values)} })`, evaluate: (env) => evaluateFields(values, env) };
  }

  private fieldValues(fields: Field[], path: string[]): FieldValue[] {
    return fields.map((field) => ({ field, value: this.fieldValue(field, [...path, field.name]) }));
  }

  private fieldValue(field: Field, path: string[]): Expression {
    if (field.kind === 'pubkey') return this.pubkey();
    if (field.kind === 'bytes') {
      const value = this.random.hex(field.size ?? this.random.below(4));
      return { source: `0x${value}`, evaluate: () => value };
    }
    const { source } = this;
    const current: Expression = { source: [source, ...path].join('.'), evaluate: (env) => read(env, source, path) };
    if (field.struct) {
      return this.random.pick([
        () => current,
        () => this.update(field.struct!, path),
        () => this.literal(field.struct!, path),
      ])();
    }
    return this.number(field, current);
  }

  private pubkey(): Expression {
    if (this.random.chance(0.4)) return { source: `pubkey(0x${PUBKEY})`, evaluate: () => PUBKEY };
    const evaluate = ({ key }: State): string => {
      if (key.length !== 2 * 33) throw new ModelRejects();
      return key;
    };
    return { source: 'key', evaluate };
  }

  private number(field: Field, current: Expression): Expression {
    const limit = 1n << BigInt(8 * field.size!);
    const constant = this.random.pick([
      0n,
      1n,
      -1n,
      limit - 1n,
      limit,
      limit / 2n - 1n,
      limit / 2n,
      1n - limit / 2n,
      -limit / 2n,
    ]);
    const currentNumber = (env: State): bigint => decodeNumber(field, current.evaluate(env) as string);
    const [source, evaluate] = this.random.pick<[string, (env: State) => bigint]>([
      // A literal that does not fit is a compile error, so it is written as a sum to test the check at runtime
      [fitsInField(field, constant) ? String(constant) : `(${constant} + 0)`, () => constant],
      ['n', ({ n }) => n],
      [current.source, currentNumber],
      [`${current.source} + n`, (env) => currentNumber(env) + env.n],
    ]);
    return { source, evaluate: (env) => encodeNumber(field, evaluate(env)) };
  }
}

const fitsInField = (field: Field, value: bigint): boolean => {
  const limit = 1n << BigInt(8 * field.size!);
  return field.kind === 'uint' ? value >= 0n && value < limit : value > -limit / 2n && value < limit / 2n;
};

interface FieldValue {
  field: Field;
  value: Expression;
}

const fieldList = (values: FieldValue[]): string =>
  values.map(({ field, value }) => `${field.name}: ${value.source}`).join(', ');

const evaluateFields = (values: FieldValue[], env: State): StructValue =>
  Object.fromEntries(values.map(({ field, value }) => [field.name, value.evaluate(env)]));

const read = (env: State, variable: string, path: string[]): Value =>
  path.reduce<Value>((value, field) => (value as StructValue)[field], variable === 'o' ? env.state : env.copies[variable]);

const assignState = ({ source, evaluate }: Expression): Statement => ({
  source: `o = ${source};`,
  execute: (env) => {
    env.state = evaluate(env) as StructValue;
  },
});

const structDefinitions = ({ name, fields }: Struct): string[] => [
  ...fields.flatMap(({ struct }) => (struct ? structDefinitions(struct) : [])),
  `struct ${name} { ${fields.map((field) => `${field.type} ${field.name};`).join(' ')} }`,
];

// `skipResult` leaves the checks on structs as the only reason to reject, so that a missing check can't go unnoticed
const contractSource = (struct: Struct, body: Statement, takesStruct: boolean): string => `
  ${structDefinitions(struct).join('\n  ')}
  contract Test() {
    function spend(${takesStruct ? struct.name : 'bytes'} x, pubkey key, int n, int choice, bytes expected, int expectedTotal, bool skipResult) {
      int total = 0;
      ${struct.name} o = ${takesStruct ? 'x' : `${struct.name}.check(x)`};
      ${body.source}
      require(skipResult || total == expectedTotal);
      require(skipResult || bytes(o) == expected);
      require(key.length < 100 && n < 99999999999 && choice < 5);
    }
  }`;

// ---- spending on the VM

const vm = createVirtualMachineBch2026(false);

const isAccepted = (asm: string, args: Uint8Array[]): boolean => {
  const redeemScript = scriptToBytecode(asmToScript(asm));
  const lockingBytecode = scriptToBytecode([Op.OP_HASH256, sha256.hash(sha256.hash(redeemScript)), Op.OP_EQUAL]);
  const unlockingBytecode = flattenBinArray([...[...args].reverse(), redeemScript].map(encodeDataPush));
  const input = {
    outpointIndex: 0,
    outpointTransactionHash: new Uint8Array(32).fill(1),
    sequenceNumber: 0,
    unlockingBytecode,
  };
  const outputs = [{ lockingBytecode: hexToBin('6a04deadbeef'), valueSatoshis: 0n }];
  const state = vm.evaluate({
    inputIndex: 0,
    sourceOutputs: [{ lockingBytecode, valueSatoshis: 100_000n }],
    transaction: { version: 2, locktime: 0, inputs: [input], outputs },
  });
  return vm.stateSuccess(state) === true;
};

const runModel = (body: Statement, env: State): State | undefined => {
  try {
    body.execute(env);
    return env;
  } catch (error) {
    if (error instanceof ModelRejects) return undefined;
    throw error;
  }
};

const isRightLength = (struct: Struct, bytes: number): boolean => {
  const hasTail = struct.fields.at(-1)!.size === undefined;
  return hasTail ? bytes >= fixedSizeOf(struct) : bytes === fixedSizeOf(struct);
};

interface Outcome {
  expected: 'accept' | 'reject';
  description: string;
}

const spendRandomly = (random: Random, struct: Struct, body: Statement, asm: string): Outcome => {
  const hasTail = struct.fields.at(-1)!.size === undefined;
  const size = fixedSizeOf(struct);
  const length = random.chance(0.85)
    ? size + (hasTail ? random.below(4) : 0)
    : Math.max(0, size + random.pick([-1, 1, -33]));
  const x = random.hex(length);
  const key = random.chance(0.7) ? '03'.repeat(33) : random.hex(random.pick([0, 32, 34, 37]));
  const n = random.pick([0n, 1n, -1n, 5n, 127n, 128n, -128n, 65536n]);
  const choice = BigInt(random.below(3));

  const start = { key, n, choice, total: 0n };
  const end = isRightLength(struct, length) ? runModel(body, { ...start, state: parse(struct, x), copies: {} }) : undefined;
  const result = end ? serialise(struct, end.state) : '';

  const spend = (expected: string): boolean =>
    isAccepted(asm, [
      hexToBin(x),
      hexToBin(key),
      encodeInt(n),
      encodeInt(choice),
      hexToBin(expected),
      encodeInt(end?.total ?? 0n),
      encodeInt(end ? 0n : 1n),
    ]);

  const description = JSON.stringify({ x, key, n: String(n), choice: String(choice), result });
  expect(spend(result), description).toBe(end !== undefined);
  if (end) expect(spend(`${result}00`), `wrong result for ${description}`).toBe(false);

  return { expected: end ? 'accept' : 'reject', description };
};

describe('random struct contracts', () => {
  it.each(SEEDS)('behave like the model with seed %i', (seed) => {
    const random = new Random(seed);
    const outcomes: Outcome[] = [];

    for (let i = 0; i < PROGRAMS_PER_SEED; i += 1) {
      const generator = new ProgramGenerator(random);
      const struct = generator.struct('S', random.below(3), random.chance(0.3));
      const body = generator.block(struct, 2);
      if (fixedSizeOf(struct) > 250) continue;

      const source = contractSource(struct, body, random.chance(0.3));
      const { bytecode } = compileString(source, { warningListener: () => {} });
      try {
        for (let j = 0; j < SPENDS_PER_PROGRAM; j += 1) outcomes.push(spendRandomly(random, struct, body, bytecode));
      } catch (error) {
        throw new Error(`Contract does not behave like the model: ${(error as Error).message}\n${source}`, { cause: error });
      }
    }

    // Both outcomes need to be common, otherwise this test does not say much
    expect(outcomes.filter(({ expected }) => expected === 'accept').length).toBeGreaterThan(20);
    expect(outcomes.filter(({ expected }) => expected === 'reject').length).toBeGreaterThan(20);
  });
});
