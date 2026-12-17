import {
  ArrayType,
  arrayType,
  BytesType,
  commonType,
  explicitlyCastable,
  parseType,
  PrimitiveType,
  TupleType,
} from '../src/index.js';

describe('type utilities', () => {
  describe('explicitlyCastable()', () => {
    it('cannot cast undefined values', () => {
      expect(explicitlyCastable(PrimitiveType.INT, undefined)).toEqual(false);
      expect(explicitlyCastable(undefined, PrimitiveType.STRING)).toEqual(false);
    });

    it('cannot cast tuples', () => {
      expect(explicitlyCastable(PrimitiveType.INT, new TupleType(PrimitiveType.INT, PrimitiveType.INT))).toEqual(false);
      expect(explicitlyCastable(new TupleType(PrimitiveType.INT, PrimitiveType.INT), PrimitiveType.STRING)).toEqual(false);
    });

    it('cannot cast between array an non-array', () => {
      expect(explicitlyCastable(PrimitiveType.INT, new ArrayType(PrimitiveType.INT))).toEqual(false);
    });

    it('cannot cast arrays if their elements cannot be cast', () => {
      expect(explicitlyCastable(new ArrayType(PrimitiveType.BOOL), new ArrayType(PrimitiveType.STRING))).toEqual(false);
    });

    it('can cast arrays if their elements can be cast', () => {
      expect(explicitlyCastable(new ArrayType(PrimitiveType.BOOL), new ArrayType(PrimitiveType.INT))).toEqual(true);
    });

    // TODO: fully test cast combinations
  });

  describe.skip('TODO: implicitlyCastable()', () => {});

  describe('commonType()', () => {
    it('returns the type itself for equal types', () => {
      expect(commonType(PrimitiveType.INT, PrimitiveType.INT)).toEqual(PrimitiveType.INT);
      expect(commonType(new BytesType(4), new BytesType(4))).toEqual(new BytesType(4));
    });

    it('returns the type that the other type can be implicitly cast to', () => {
      expect(commonType(PrimitiveType.PUBKEY, new BytesType())).toEqual(new BytesType());
      expect(commonType(new BytesType(), new BytesType(4))).toEqual(new BytesType());
    });

    it('returns unbounded bytes for bounded bytes types of different sizes', () => {
      expect(commonType(new BytesType(4), new BytesType(8))).toEqual(new BytesType());
    });

    it('returns undefined for incompatible or missing types', () => {
      expect(commonType(PrimitiveType.INT, PrimitiveType.BOOL)).toBeUndefined();
      expect(commonType(PrimitiveType.PUBKEY, new BytesType(33))).toBeUndefined();
      expect(commonType(PrimitiveType.VOID, PrimitiveType.VOID)).toBeUndefined();
      expect(commonType(undefined, PrimitiveType.INT)).toBeUndefined();
    });
  });

  describe('arrayType()', () => {
    it('returns the common type of all elements', () => {
      expect(arrayType([PrimitiveType.INT, PrimitiveType.INT])).toEqual(PrimitiveType.INT);
      expect(arrayType([new BytesType(4), new BytesType(8), new BytesType(4)])).toEqual(new BytesType());
    });

    it('returns undefined for empty arrays', () => {
      expect(arrayType([])).toBeUndefined();
    });

    it('returns undefined for incompatible or invalid elements', () => {
      expect(arrayType([PrimitiveType.INT, PrimitiveType.STRING])).toBeUndefined();
      expect(arrayType([PrimitiveType.VOID])).toBeUndefined();
    });
  });

  describe.skip('TODO: implicitlyCastableSignature()', () => {});

  describe('parseType()', () => {
    it('should parse primitive type strings', () => {
      expect(parseType('int')).toEqual(PrimitiveType.INT);
      expect(parseType('bool')).toEqual(PrimitiveType.BOOL);
      expect(parseType('string')).toEqual(PrimitiveType.STRING);
      expect(parseType('pubkey')).toEqual(PrimitiveType.PUBKEY);
      expect(parseType('sig')).toEqual(PrimitiveType.SIG);
      expect(parseType('datasig')).toEqual(PrimitiveType.DATASIG);
    });

    it('should parse bytes type strings', () => {
      expect(parseType('bytes')).toEqual(new BytesType());
      expect(parseType('bytes1')).toEqual(new BytesType(1));
      expect(parseType('bytes32')).toEqual(new BytesType(32));
      expect(parseType('bytes256')).toEqual(new BytesType(256));
    });
  });
});
