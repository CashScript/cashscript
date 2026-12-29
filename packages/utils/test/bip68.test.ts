import { decodeBip68, encodeBip68 } from '../src/index.js';

describe('bip68 utils', () => {
  describe('decodeBip68()', () => {
    it('should decode blocks', () => {
      expect(decodeBip68(0)).toEqual({ blocks: 0 });
      expect(decodeBip68(144)).toEqual({ blocks: 144 });
      expect(decodeBip68(0xffff)).toEqual({ blocks: 65535 });
    });

    it('should decode seconds', () => {
      expect(decodeBip68(0x400000)).toEqual({ seconds: 0 });
      expect(decodeBip68(0x400001)).toEqual({ seconds: 512 });
      expect(decodeBip68(0x40ffff)).toEqual({ seconds: 33553920 });
    });

    it('should return an empty object when the disable flag is set', () => {
      expect(decodeBip68(0x80000000)).toEqual({});
      expect(decodeBip68(0xffffffff)).toEqual({});
    });
  });

  describe('encodeBip68()', () => {
    it('should encode blocks', () => {
      expect(encodeBip68({ blocks: 0 })).toBe(0);
      expect(encodeBip68({ blocks: 144 })).toBe(144);
      expect(encodeBip68({ blocks: 65535 })).toBe(0xffff);
    });

    it('should encode seconds as 512-second units with the type flag', () => {
      expect(encodeBip68({ seconds: 0 })).toBe(0x400000);
      expect(encodeBip68({ seconds: 512 })).toBe(0x400001);
      expect(encodeBip68({ seconds: 33553920 })).toBe(0x40ffff);
    });

    it('should reject negative, fractional and out-of-range blocks', () => {
      for (const blocks of [-1, 1.5, 65536, NaN, Infinity]) {
        expect(() => encodeBip68({ blocks })).toThrow('Expected blocks to be an integer between 0 and 65535');
      }
    });

    it('should reject negative, fractional and out-of-range seconds', () => {
      for (const seconds of [-512, -1, 1.5, 33553920 + 512, NaN, Infinity]) {
        expect(() => encodeBip68({ seconds })).toThrow('Expected seconds to be an integer between 0 and 33553920');
      }
    });

    it('should reject seconds that are not a multiple of 512', () => {
      expect(() => encodeBip68({ seconds: 1000 })).toThrow('Expected Number seconds as a multiple of 512');
    });

    it('should reject empty input', () => {
      expect(() => encodeBip68({})).toThrow('Expected either blocks or seconds');
      expect(() => encodeBip68({ blocks: undefined, seconds: undefined })).toThrow('Expected either blocks or seconds');
    });

    it('should reject both blocks and seconds', () => {
      expect(() => encodeBip68({ blocks: 1, seconds: 512 })).toThrow('Cannot encode blocks AND seconds');
    });
  });
});
