import { hexToBin, VmNumberError } from '@bitauth/libauth';
import {
  decodeBool,
  decodeInt,
  decodeIntFromFixedBytes,
  decodeString,
  encodeBool,
  encodeInt,
  encodeIntAsFixedBytes,
  encodeString,
  placeholder,
} from '../src/index.js';

describe('data utils', () => {
  describe('encodeBool()', () => {
    it('should encode true', () => {
      expect(encodeBool(true)).toEqual(new Uint8Array([1]));
    });

    it('should encode false', () => {
      expect(encodeBool(false)).toEqual(new Uint8Array([]));
    });
  });

  describe('decodeBool()', () => {
    it('should decode positive values as true', () => {
      expect(decodeBool(hexToBin('01'))).toEqual(true);
      expect(decodeBool(hexToBin('e803'))).toEqual(true);
    });

    it('should decode negative values as true', () => {
      expect(decodeBool(hexToBin('81'))).toEqual(true);
      expect(decodeBool(hexToBin('e883'))).toEqual(true);
    });

    it('should decode zero values as false', () => {
      expect(decodeBool(hexToBin(''))).toEqual(false);
      expect(decodeBool(hexToBin('00'))).toEqual(false);
      expect(decodeBool(hexToBin('80'))).toEqual(false);
      expect(decodeBool(hexToBin('000000000000'))).toEqual(false);
      expect(decodeBool(hexToBin('000000000080'))).toEqual(false);
    });
  });

  describe('encodeInt()', () => {
    it('should encode integers', () => {
      expect(encodeInt(0n)).toEqual(hexToBin(''));
      expect(encodeInt(BigInt(-0))).toEqual(hexToBin(''));
      expect(encodeInt(1n)).toEqual(hexToBin('01'));
      expect(encodeInt(BigInt(-1))).toEqual(hexToBin('81'));
      expect(encodeInt(1000n)).toEqual(hexToBin('e803'));
      expect(encodeInt(BigInt(-1000))).toEqual(hexToBin('e883'));
      expect(encodeInt(100000000000000n)).toEqual(hexToBin('00407a10f35a'));
    });
  });

  describe('decodeInt()', () => {
    it('should decode integers', () => {
      expect(decodeInt(hexToBin(''))).toEqual(0n);
      expect(decodeInt(hexToBin('01'))).toEqual(1n);
      expect(decodeInt(hexToBin('81'))).toEqual(BigInt(-1));
      expect(decodeInt(hexToBin('e803'))).toEqual(1000n);
      expect(decodeInt(hexToBin('e883'))).toEqual(BigInt(-1000));
      expect(decodeInt(hexToBin('00407a10f35a'))).toEqual(100000000000000n);
      expect(decodeInt(hexToBin('00000000000000000001'))).toEqual(4722366482869645213696n);
    });

    it('should throw if the integer is not minimally encoded', () => {
      const expectedError = VmNumberError.requiresMinimal;
      expect(() => decodeInt(hexToBin('00'))).toThrow(expectedError);
      expect(() => decodeInt(hexToBin('80'))).toThrow(expectedError);
      expect(() => decodeInt(hexToBin('e80300'))).toThrow(expectedError);
    });

    it('should throw if the integer is too large', () => {
      const expectedError = VmNumberError.outOfRange;
      expect(() => decodeInt(hexToBin('00000000000000000001'), 8)).toThrow(expectedError);
      expect(() => decodeInt(hexToBin('000001'), 2)).toThrow(expectedError);
    });
  });

  describe('decodeIntFromFixedBytes()', () => {
    it('should round-trip fixed-width encoded integers', () => {
      expect(decodeIntFromFixedBytes(encodeIntAsFixedBytes(0n, 4), 4)).toEqual(0n);
      expect(decodeIntFromFixedBytes(encodeIntAsFixedBytes(1n, 4), 4)).toEqual(1n);
      expect(decodeIntFromFixedBytes(encodeIntAsFixedBytes(-1000n, 4), 4)).toEqual(-1000n);
      expect(decodeIntFromFixedBytes(encodeIntAsFixedBytes(4722366482869645213696n, 16))).toEqual(4722366482869645213696n);
      expect(decodeIntFromFixedBytes(hexToBin('00000080'))).toEqual(0n);
    });

    it('should throw when byteLength does not match', () => {
      expect(() => decodeIntFromFixedBytes(encodeIntAsFixedBytes(1n, 4), 8)).toThrow('Expected 8 bytes, got 4');
    });
  });

  describe('encodeString()', () => {
    it('should encode utf8 strings', () => {
      expect(encodeString('Hello World')).toEqual(hexToBin('48656c6c6f20576f726c64'));
    });
  });

  describe('decodeString()', () => {
    it('should decode utf8 strings', () => {
      expect(decodeString(hexToBin('48656c6c6f20576f726c64'))).toEqual('Hello World');
    });
  });

  describe('placeholder()', () => {
    it('should create a placeholder Uint8Array', () => {
      expect(placeholder(0)).toEqual(hexToBin(''));
      expect(placeholder(10)).toEqual(hexToBin('00000000000000000000'));
    });
  });
});
