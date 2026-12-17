export type Type = PrimitiveType | ArrayType | TupleType | BytesType;

export class ArrayType {
  constructor(
    public elementType: Type,
    public bound?: number,
  ) {}

  toString(): string {
    return `${this.elementType}[${this.bound ?? ''}]`;
  }
}

export class BytesType {
  constructor(public bound?: number) {}

  static fromString(str: string): BytesType {
    const bound = str === 'byte' ? 1 : Number.parseInt(str.substring(5), 10) || undefined;
    return new BytesType(bound);
  }

  toString(): string {
    return `bytes${this.bound ?? ''}`;
  }
}

export class TupleType {
  constructor(public elementTypes: Type[]) {}

  toString(): string {
    return `(${this.elementTypes.join(', ')})`;
  }
}

export enum PrimitiveType {
  INT = 'int',
  BOOL = 'bool',
  STRING = 'string',
  // ADDRESS = 'address',
  PUBKEY = 'pubkey',
  SIG = 'sig',
  DATASIG = 'datasig',
  ANY = 'any',
  VOID = 'void',
}

const ExplicitlyCastableTo: { [key in PrimitiveType]: PrimitiveType[] } = {
  [PrimitiveType.INT]: [PrimitiveType.INT, PrimitiveType.BOOL],
  [PrimitiveType.BOOL]: [PrimitiveType.BOOL, PrimitiveType.INT],
  [PrimitiveType.STRING]: [PrimitiveType.STRING],
  [PrimitiveType.PUBKEY]: [PrimitiveType.PUBKEY],
  [PrimitiveType.SIG]: [PrimitiveType.SIG],
  [PrimitiveType.DATASIG]: [PrimitiveType.DATASIG],
  [PrimitiveType.ANY]: [],
  [PrimitiveType.VOID]: [],
};

export function explicitlyCastable(from?: Type, to?: Type): boolean {
  if (!from || !to) return false;

  // `void` is not a real value type, so it can never participate in a cast
  if (from === PrimitiveType.VOID || to === PrimitiveType.VOID) return false;

  // Tuples can't be cast
  if (from instanceof TupleType || to instanceof TupleType) return false;

  // Arrays can be cast if their elements can be cast (don't think this is actually used ever)
  if (from instanceof ArrayType && to instanceof ArrayType) {
    return explicitlyCastable(from.elementType, to.elementType);
  }

  // Can't cast between Array and non-Array
  if (from instanceof ArrayType || to instanceof ArrayType) return false;

  if (to instanceof BytesType) {
    // Can't cast bool to bytes
    if (from === PrimitiveType.BOOL) return false;
    // Can cast int to any size bytes
    if (from === PrimitiveType.INT) return true;

    // Can freely cast to unbounded bytes
    if (!to.bound) return true;

    if (from instanceof BytesType) {
      // Can freely cast from unbounded bytes
      if (!from.bound) return true;
      // Can only cast bounded bytes to bounded bytes if bounds are equal
      return from.bound === to.bound;
    }

    // Cannot cast other primitive types directly to bounded bytes types
    return false;
  }

  if (from instanceof BytesType) {
    // Can cast any bytes to int
    if (to === PrimitiveType.INT) return true;
    // Can't cast bytes to bool or string
    if (to === PrimitiveType.BOOL) return false;
    if (to === PrimitiveType.STRING) return false;
    // Can cast any bytes to pubkey, sig, datasig
    if (to === PrimitiveType.PUBKEY) return true;
    if (to === PrimitiveType.SIG) return true;
    if (to === PrimitiveType.DATASIG) return true;
    return true;
  }

  return ExplicitlyCastableTo[from].includes(to);
}

export function implicitlyCastable(actual?: Type, expected?: Type): boolean {
  if (!actual || !expected) return false;

  // `void` is not a real value type, so it can never be assigned to or from (not even to `any`)
  if (actual === PrimitiveType.VOID || expected === PrimitiveType.VOID) return false;

  if (actual instanceof TupleType && expected instanceof TupleType) {
    return (
      actual.elementTypes.length === expected.elementTypes.length &&
      actual.elementTypes.every((elementType, i) => implicitlyCastable(elementType, expected.elementTypes[i]))
    );
  }

  // Can't cast between Tuple and non-Tuple
  if (actual instanceof TupleType || expected instanceof TupleType) return false;

  // Arrays can be cast if their elements can be cast (don't think this is actually used ever)
  if (actual instanceof ArrayType && expected instanceof ArrayType) {
    return implicitlyCastable(actual.elementType, expected.elementType);
  }

  // Can't cast between Array and non-Array
  if (actual instanceof ArrayType || expected instanceof ArrayType) return false;

  // Anything can be implicitly cast to ANY
  if (expected === PrimitiveType.ANY) return true;

  if (expected instanceof BytesType) {
    // Can't implicitly cast bool, int, string to bytes
    if (actual === PrimitiveType.BOOL) return false;
    if (actual === PrimitiveType.INT) return false;
    if (actual === PrimitiveType.STRING) return false;

    // Can freely cast to unbounded bytes
    if (!expected.bound) return true;

    if (actual instanceof BytesType) {
      // Cannot implicitly cast from unbounded bytes
      if (!actual.bound) return false;
      // Can only cast bounded bytes to bounded bytes if bounds are equal
      return actual.bound === expected.bound;
    }

    // Cannot cast other primitive types directly to bounded bytes types
    return false;
  }

  // Other primitive types can only be implicitly cast to themselves
  return actual === expected;
}

// The type that both types can be implicitly cast to, or undefined if the types are incompatible
export function commonType(left?: Type, right?: Type): Type | undefined {
  if (implicitlyCastable(left, right)) return right;
  if (implicitlyCastable(right, left)) return left;
  if (left instanceof BytesType && right instanceof BytesType) return new BytesType();
  return undefined;
}

export function arrayType(types: Type[]): Type | undefined {
  // The first element is also compared with itself, so that a single invalid element (e.g. void) is rejected
  return types.reduce<Type | undefined>((result, type) => commonType(result, type), types[0]);
}

export function implicitlyCastableSignature(actual: Type[], expected: Type[]): boolean {
  if (actual.length !== expected.length) return false;
  return expected.every((t, i) => implicitlyCastable(actual[i], t));
}

export function parseType(str: string): Type {
  if (str.startsWith('byte')) return BytesType.fromString(str);
  return PrimitiveType[str.toUpperCase() as keyof typeof PrimitiveType];
}

export function isPrimitive(type: Type): type is PrimitiveType {
  return Boolean(PrimitiveType[type.toString().toUpperCase() as keyof typeof PrimitiveType]);
}

export interface LocationI {
  start: {
    line: number;
    column: number;
  };
  end: {
    line: number;
    column: number;
  };
}

export type SingleLocationData = {
  location: LocationI;
  positionHint: PositionHint;
};

export type FullLocationData = Array<SingleLocationData>;

// Denotes whether an opcode belongs to the "start" or "end" of the statement it's in (defaults to "start")
// Examples:
// require(true); --> the OP_VERIFY comes after the condition (OP_TRUE), so it should get a PositionHint.END
// !true --> the OP_NOT comes after the condition (OP_TRUE), so it should get a PositionHint.END
// if (true) { ... } --> the OP_IF comes before the body, so it should get a PositionHint.START,
//                       the OP_ENDIF comes after the body, so it should get a PositionHint.END
export enum PositionHint {
  START = 0,
  END = 1,
}

// Semantic tags for compiler-injected opcodes that have no (or misleading) user source
export enum SourceTagKind {
  FOR_UPDATE = 'fu',
  LOCKTIME_GUARD = 'lg',
  PARAMETER_VALIDATION = 'pv',
  SCOPE_CLEANUP = 'sc',
  LOOP_CONDITION = 'lc',
}

export interface SourceTagEntry {
  startIndex: number; // first opcode index (inclusive)
  endIndex: number; // last opcode index (inclusive)
  kind: SourceTagKind;
}
