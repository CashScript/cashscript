import {
  ArrayType,
  arrayType,
  BytesType,
  explicitlyCastable,
  implicitlyCastable,
  implicitlyCastableSignature,
  parseType,
  PrimitiveType,
  StructType,
  TupleType,
} from '../src/index.js';

describe('type utilities', () => {
  describe('explicitlyCastable()', () => {
    it('cannot cast undefined values', () => {
      expect(explicitlyCastable(PrimitiveType.INT, undefined)).toEqual(false);
      expect(explicitlyCastable(undefined, PrimitiveType.STRING)).toEqual(false);
    });

    it('cannot cast tuples', () => {
      expect(explicitlyCastable(PrimitiveType.INT, new TupleType([PrimitiveType.INT, PrimitiveType.INT]))).toEqual(false);
      expect(explicitlyCastable(new TupleType([PrimitiveType.INT, PrimitiveType.INT]), PrimitiveType.STRING)).toEqual(false);
    });

    it('cannot cast between array and non-array', () => {
      expect(explicitlyCastable(PrimitiveType.INT, new ArrayType(PrimitiveType.INT))).toEqual(false);
    });

    it('cannot cast arrays if their elements cannot be cast', () => {
      expect(explicitlyCastable(new ArrayType(PrimitiveType.BOOL), new ArrayType(PrimitiveType.STRING))).toEqual(false);
    });

    it('can cast arrays if their elements can be cast', () => {
      expect(explicitlyCastable(new ArrayType(PrimitiveType.BOOL), new ArrayType(PrimitiveType.INT))).toEqual(true);
    });

    it('cannot cast to or from void', () => {
      expect(explicitlyCastable(PrimitiveType.VOID, new BytesType())).toEqual(false);
      expect(explicitlyCastable(PrimitiveType.INT, PrimitiveType.VOID)).toEqual(false);
    });

    it('can cast int, bool, string, pubkey, sig and datasig to themselves', () => {
      expect(explicitlyCastable(PrimitiveType.INT, PrimitiveType.INT)).toEqual(true);
      expect(explicitlyCastable(PrimitiveType.STRING, PrimitiveType.STRING)).toEqual(true);
      expect(explicitlyCastable(PrimitiveType.PUBKEY, PrimitiveType.PUBKEY)).toEqual(true);
    });

    it('can cast between int and bool', () => {
      expect(explicitlyCastable(PrimitiveType.INT, PrimitiveType.BOOL)).toEqual(true);
      expect(explicitlyCastable(PrimitiveType.BOOL, PrimitiveType.INT)).toEqual(true);
    });

    it('cannot cast between other primitive types', () => {
      expect(explicitlyCastable(PrimitiveType.INT, PrimitiveType.STRING)).toEqual(false);
      expect(explicitlyCastable(PrimitiveType.STRING, PrimitiveType.INT)).toEqual(false);
      expect(explicitlyCastable(PrimitiveType.PUBKEY, PrimitiveType.SIG)).toEqual(false);
      expect(explicitlyCastable(PrimitiveType.SIG, PrimitiveType.DATASIG)).toEqual(false);
    });

    it('can cast int to any bytes type', () => {
      expect(explicitlyCastable(PrimitiveType.INT, new BytesType())).toEqual(true);
      expect(explicitlyCastable(PrimitiveType.INT, new BytesType(4))).toEqual(true);
    });

    it('cannot cast bool to bytes', () => {
      expect(explicitlyCastable(PrimitiveType.BOOL, new BytesType())).toEqual(false);
      expect(explicitlyCastable(PrimitiveType.BOOL, new BytesType(1))).toEqual(false);
    });

    it('can cast string, pubkey, sig and datasig to unbounded bytes only', () => {
      const types = [PrimitiveType.STRING, PrimitiveType.PUBKEY, PrimitiveType.SIG, PrimitiveType.DATASIG];

      types.forEach((type) => {
        expect(explicitlyCastable(type, new BytesType())).toEqual(true);
        expect(explicitlyCastable(type, new BytesType(33))).toEqual(false);
      });
    });

    it('can cast between bytes types unless both are bounded with different bounds', () => {
      expect(explicitlyCastable(new BytesType(), new BytesType())).toEqual(true);
      expect(explicitlyCastable(new BytesType(), new BytesType(4))).toEqual(true);
      expect(explicitlyCastable(new BytesType(4), new BytesType())).toEqual(true);
      expect(explicitlyCastable(new BytesType(4), new BytesType(4))).toEqual(true);
      expect(explicitlyCastable(new BytesType(4), new BytesType(8))).toEqual(false);
    });

    it('can cast bytes to int, pubkey, sig and datasig', () => {
      const types = [PrimitiveType.INT, PrimitiveType.PUBKEY, PrimitiveType.SIG, PrimitiveType.DATASIG];

      types.forEach((type) => {
        expect(explicitlyCastable(new BytesType(), type)).toEqual(true);
        expect(explicitlyCastable(new BytesType(4), type)).toEqual(true);
      });
    });

    it('cannot cast bytes to bool or string', () => {
      expect(explicitlyCastable(new BytesType(), PrimitiveType.BOOL)).toEqual(false);
      expect(explicitlyCastable(new BytesType(), PrimitiveType.STRING)).toEqual(false);
    });

    it('handles StructType explicit casts', () => {
      const fixed = new StructType(
        'LoanState',
        [
          { name: 'id', type: new BytesType(1), size: 1, offset: 0 },
          { name: 'debt', type: new BytesType(6), size: 6, offset: 1 },
        ],
        7,
        false,
      );
      const dynamic = new StructType(
        'Packet',
        [
          { name: 'kind', type: new BytesType(1), size: 1, offset: 0 },
          { name: 'payload', type: new BytesType(), offset: 1 },
        ],
        1,
        true,
      );
      const other = new StructType('Other', [{ name: 'raw', type: new BytesType(7), size: 7, offset: 0 }], 7, false);

      expect(explicitlyCastable(new BytesType(), fixed)).toEqual(true);
      expect(explicitlyCastable(new BytesType(7), fixed)).toEqual(true);
      expect(explicitlyCastable(new BytesType(8), fixed)).toEqual(false);
      expect(explicitlyCastable(PrimitiveType.INT, fixed)).toEqual(false);

      expect(explicitlyCastable(new BytesType(), dynamic)).toEqual(true);
      expect(explicitlyCastable(new BytesType(1), dynamic)).toEqual(true);
      expect(explicitlyCastable(new BytesType(10), dynamic)).toEqual(true);

      expect(explicitlyCastable(fixed, fixed)).toEqual(true);
      expect(explicitlyCastable(fixed, other)).toEqual(false);
      expect(explicitlyCastable(fixed, new BytesType())).toEqual(true);
      expect(explicitlyCastable(fixed, new BytesType(7))).toEqual(true);
      expect(explicitlyCastable(fixed, new BytesType(8))).toEqual(false);
      expect(explicitlyCastable(fixed, PrimitiveType.INT)).toEqual(true);
    });
  });

  describe('implicitlyCastable()', () => {
    it('cannot cast undefined values', () => {
      expect(implicitlyCastable(PrimitiveType.INT, undefined)).toEqual(false);
      expect(implicitlyCastable(undefined, PrimitiveType.INT)).toEqual(false);
    });

    it('cannot cast to or from void', () => {
      expect(implicitlyCastable(PrimitiveType.VOID, PrimitiveType.ANY)).toEqual(false);
      expect(implicitlyCastable(PrimitiveType.INT, PrimitiveType.VOID)).toEqual(false);
    });

    it('can cast primitive and bytes types to any', () => {
      expect(implicitlyCastable(PrimitiveType.INT, PrimitiveType.ANY)).toEqual(true);
      expect(implicitlyCastable(new BytesType(4), PrimitiveType.ANY)).toEqual(true);
    });

    it('can cast primitive types to themselves, but not to other primitive types', () => {
      expect(implicitlyCastable(PrimitiveType.INT, PrimitiveType.INT)).toEqual(true);
      expect(implicitlyCastable(PrimitiveType.INT, PrimitiveType.BOOL)).toEqual(false);
      expect(implicitlyCastable(PrimitiveType.BOOL, PrimitiveType.INT)).toEqual(false);
      expect(implicitlyCastable(PrimitiveType.SIG, PrimitiveType.DATASIG)).toEqual(false);
    });

    it('can cast pubkey, sig, datasig and bounded bytes to unbounded bytes', () => {
      expect(implicitlyCastable(PrimitiveType.PUBKEY, new BytesType())).toEqual(true);
      expect(implicitlyCastable(PrimitiveType.SIG, new BytesType())).toEqual(true);
      expect(implicitlyCastable(PrimitiveType.DATASIG, new BytesType())).toEqual(true);
      expect(implicitlyCastable(new BytesType(4), new BytesType())).toEqual(true);
    });

    it('cannot cast int, bool or string to bytes', () => {
      expect(implicitlyCastable(PrimitiveType.INT, new BytesType())).toEqual(false);
      expect(implicitlyCastable(PrimitiveType.BOOL, new BytesType())).toEqual(false);
      expect(implicitlyCastable(PrimitiveType.STRING, new BytesType())).toEqual(false);
    });

    it('can only cast to bounded bytes from bytes with the same bound', () => {
      expect(implicitlyCastable(new BytesType(4), new BytesType(4))).toEqual(true);
      expect(implicitlyCastable(new BytesType(4), new BytesType(8))).toEqual(false);
      expect(implicitlyCastable(new BytesType(), new BytesType(4))).toEqual(false);
      expect(implicitlyCastable(PrimitiveType.PUBKEY, new BytesType(33))).toEqual(false);
    });

    it('cannot cast bytes to pubkey, sig or datasig', () => {
      expect(implicitlyCastable(new BytesType(), PrimitiveType.PUBKEY)).toEqual(false);
      expect(implicitlyCastable(new BytesType(33), PrimitiveType.PUBKEY)).toEqual(false);
      expect(implicitlyCastable(new BytesType(), PrimitiveType.SIG)).toEqual(false);
      expect(implicitlyCastable(new BytesType(), PrimitiveType.DATASIG)).toEqual(false);
    });

    it('can cast tuples of the same length if their elements can be cast', () => {
      const tuple = new TupleType([new BytesType(4), PrimitiveType.INT]);

      expect(implicitlyCastable(tuple, new TupleType([new BytesType(), PrimitiveType.INT]))).toEqual(true);
      expect(implicitlyCastable(tuple, new TupleType([new BytesType(), PrimitiveType.BOOL]))).toEqual(false);
      expect(implicitlyCastable(tuple, new TupleType([new BytesType()]))).toEqual(false);
    });

    it('cannot cast between tuple and non-tuple', () => {
      expect(implicitlyCastable(new TupleType([PrimitiveType.INT]), PrimitiveType.INT)).toEqual(false);
      expect(implicitlyCastable(PrimitiveType.INT, new TupleType([PrimitiveType.INT]))).toEqual(false);
    });

    it('can cast arrays if their elements can be cast', () => {
      expect(implicitlyCastable(new ArrayType(new BytesType(4)), new ArrayType(new BytesType()))).toEqual(true);
      expect(implicitlyCastable(new ArrayType(PrimitiveType.INT), new ArrayType(PrimitiveType.BOOL))).toEqual(false);
    });

    it('cannot cast between array and non-array', () => {
      expect(implicitlyCastable(new ArrayType(PrimitiveType.INT), PrimitiveType.INT)).toEqual(false);
      expect(implicitlyCastable(PrimitiveType.INT, new ArrayType(PrimitiveType.INT))).toEqual(false);
    });

    it('handles StructType implicit casts', () => {
      const fixed = new StructType(
        'LoanState',
        [
          { name: 'id', type: new BytesType(1), size: 1, offset: 0 },
          { name: 'debt', type: new BytesType(6), size: 6, offset: 1 },
        ],
        7,
        false,
      );
      const dynamic = new StructType(
        'Packet',
        [
          { name: 'kind', type: new BytesType(1), size: 1, offset: 0 },
          { name: 'payload', type: new BytesType(), offset: 1 },
        ],
        1,
        true,
      );
      const other = new StructType('Other', [{ name: 'raw', type: new BytesType(7), size: 7, offset: 0 }], 7, false);

      expect(implicitlyCastable(fixed, fixed)).toEqual(true);
      expect(implicitlyCastable(fixed, other)).toEqual(false);
      expect(implicitlyCastable(fixed, new BytesType())).toEqual(true);
      expect(implicitlyCastable(fixed, new BytesType(7))).toEqual(true);
      expect(implicitlyCastable(fixed, new BytesType(8))).toEqual(false);
      expect(implicitlyCastable(fixed, PrimitiveType.ANY)).toEqual(true);
      expect(implicitlyCastable(dynamic, new BytesType())).toEqual(true);
      expect(implicitlyCastable(dynamic, new BytesType(1))).toEqual(false);
      expect(implicitlyCastable(new BytesType(), fixed)).toEqual(false);
      expect(implicitlyCastable(new BytesType(7), fixed)).toEqual(false);
    });
  });

  describe('arrayType()', () => {
    it('returns the type that all elements can be implicitly cast to', () => {
      expect(arrayType([PrimitiveType.INT, PrimitiveType.INT])).toEqual(PrimitiveType.INT);
      expect(arrayType([new BytesType(4), new BytesType()])).toEqual(new BytesType());
      expect(arrayType([new BytesType(4), new BytesType(8), new BytesType(4)])).toEqual(new BytesType());
    });

    it('returns undefined for empty arrays', () => {
      expect(arrayType([])).toBeUndefined();
    });

    it('returns undefined for incompatible elements', () => {
      expect(arrayType([PrimitiveType.INT, PrimitiveType.STRING])).toBeUndefined();
    });
  });

  describe('implicitlyCastableSignature()', () => {
    it('can cast signatures if all types can be cast', () => {
      const expected = [new BytesType(), PrimitiveType.INT];

      expect(implicitlyCastableSignature([], [])).toEqual(true);
      expect(implicitlyCastableSignature([PrimitiveType.PUBKEY, PrimitiveType.INT], expected)).toEqual(true);
    });

    it('cannot cast signatures if any of the types cannot be cast', () => {
      const expected = [new BytesType(), PrimitiveType.INT];

      expect(implicitlyCastableSignature([PrimitiveType.PUBKEY, PrimitiveType.BOOL], expected)).toEqual(false);
    });

    it('cannot cast signatures of different lengths', () => {
      const expected = [new BytesType(), PrimitiveType.INT];

      expect(implicitlyCastableSignature([PrimitiveType.PUBKEY], expected)).toEqual(false);
      expect(implicitlyCastableSignature([PrimitiveType.PUBKEY, PrimitiveType.INT, PrimitiveType.INT], expected)).toEqual(
        false,
      );
    });
  });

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
