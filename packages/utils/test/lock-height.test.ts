import { isRelativeLockMet, toLockHeight } from '../src/lock-height.js';
import { locktimeVectors, sequenceVectors } from './fixtures/lock-height.fixture.js';

const CHIPNET_ACTIVATION_HEIGHT = 332_450;

describe('lock heights', () => {
  describe('toLockHeight()', () => {
    it.each([
      [0, 0],
      [332_449, 332_449],
      [332_450, 332_450],
      [332_451, 332_450],
      [332_459, 332_450],
      [332_460, 332_451],
      [342_450, 333_450],
    ])('should convert chipnet block height %i to lock height %i', (blockHeight, lockHeight) => {
      expect(toLockHeight(blockHeight, CHIPNET_ACTIVATION_HEIGHT)).toBe(lockHeight);
    });

    it('should return the block height when there is no activation height', () => {
      expect(toLockHeight(900_000, Infinity)).toBe(900_000);
    });

    // A transaction is valid in block N if its locktime is at most the lock height of block N - 1
    it.each(locktimeVectors)('should match CHIP vector $name', ({ lockTime, activationHeight, blocks }) => {
      blocks.forEach(([block, isFinal]) => {
        expect(lockTime <= toLockHeight(block - 1, activationHeight)).toBe(isFinal);
      });
    });

    it.each([-1, 1.5, NaN, Infinity])('should reject block height %d', (blockHeight) => {
      expect(() => toLockHeight(blockHeight, 100)).toThrow(/Invalid block height/);
    });

    it.each([-1, 1.5, NaN])('should reject activation height %d', (activationHeight) => {
      expect(() => toLockHeight(100, activationHeight)).toThrow(/Invalid activation height/);
    });
  });

  describe('isRelativeLockMet()', () => {
    it.each(sequenceVectors)('should match CHIP vector $name', (vector) => {
      const { relativeLock, fundingHeight, activationHeight, blocks } = vector;

      blocks.forEach(([block, isMature]) => {
        const currentHeight = block - 1;
        const isConfirmed = fundingHeight <= currentHeight;
        const options = { relativeLock, currentHeight, activationHeight };

        expect(isRelativeLockMet({ ...options, fundingHeight: isConfirmed ? fundingHeight : undefined })).toBe(isMature);
      });
    });

    it('should not be the same as subtracting lock heights', () => {
      const fundingHeight = 332_459;
      const currentHeight = 332_460;
      const lockHeightDifference =
        toLockHeight(currentHeight, CHIPNET_ACTIVATION_HEIGHT) - toLockHeight(fundingHeight, CHIPNET_ACTIVATION_HEIGHT);

      expect(lockHeightDifference).toBe(1);
      expect(
        isRelativeLockMet({ relativeLock: 1, fundingHeight, currentHeight, activationHeight: CHIPNET_ACTIVATION_HEIGHT }),
      ).toBe(false);
    });

    it('should treat an unconfirmed UTXO as part of the next block', () => {
      const options = { currentHeight: 400_000, activationHeight: CHIPNET_ACTIVATION_HEIGHT };
      expect(isRelativeLockMet({ ...options, relativeLock: 0 })).toBe(true);
      expect(isRelativeLockMet({ ...options, relativeLock: 1 })).toBe(false);
    });

    it.each([-1, 0, 1.5, 101])('should reject funding height %d', (fundingHeight) => {
      const options = { relativeLock: 1, fundingHeight, currentHeight: 100, activationHeight: Infinity };
      expect(() => isRelativeLockMet(options)).toThrow(/Invalid funding height/);
    });

    it.each([-1, 1.5, 65_536])('should reject relative lock %d', (relativeLock) => {
      const options = { relativeLock, fundingHeight: 1, currentHeight: 100, activationHeight: Infinity };
      expect(() => isRelativeLockMet(options)).toThrow(/Invalid relative lock/);
    });
  });
});
