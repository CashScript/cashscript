// Lock heights for the one-minute block upgrade (CHIP-2025-03: Faster Blocks for Bitcoin Cash).
//
// After the upgrade a block takes 1 minute instead of 10, but block-height locks still count in units of 10 minutes. Every
// block therefore adds a number of ticks (seconds) to the chain, and locks are compared to the total number of ticks.
const LOCK_UNIT_TICKS = 600;
const TEN_MINUTE_BLOCK_TICKS = 600;
const ONE_MINUTE_BLOCK_TICKS = 60;

const RELATIVE_LOCK_MAX = 0xffff;

/**
 * Convert a block height to a lock height: the height that block-height locks (`tx.time` and `tx.locktime`) count in.
 *
 * This is also the highest block-height locktime that the network accepts while `blockHeight` is the latest block.
 *
 * @param blockHeight - The block height to convert.
 * @param activationHeight - The last block with the old rules: one-minute blocks start at the block after it. Use
 *   `Infinity` for a network without a known activation height that has not activated yet.
 * @returns The lock height, which is equal to the block height up to and including the activation height.
 */
export function toLockHeight(blockHeight: number, activationHeight: number): number {
  assertHeight('block height', blockHeight);
  assertActivationHeight(activationHeight);

  return Math.floor(getChainTicks(blockHeight, activationHeight) / LOCK_UNIT_TICKS);
}

export interface RelativeLockOptions {
  /** The relative lock in units of 10 minutes, as used in `this.age` and the input's sequence number. */
  relativeLock: number;
  /** Height of the block that includes the UTXO. Leave out for an unconfirmed UTXO. */
  fundingHeight?: number;
  /** Height of the latest block. */
  currentHeight: number;
  /** See `toLockHeight()`. */
  activationHeight: number;
}

/**
 * Check whether a UTXO is old enough to be spent in the next block with a block-based relative lock (`this.age`).
 *
 * Use this instead of subtracting two lock heights: these are rounded down, so their difference can be 1 too high or low.
 *
 * @param options - The relative lock and the heights to compare.
 * @returns `true` if the network accepts the relative lock now.
 */
export function isRelativeLockMet(options: RelativeLockOptions): boolean {
  const { relativeLock, fundingHeight, currentHeight, activationHeight } = options;
  assertRelativeLock(relativeLock);
  assertHeight('current height', currentHeight);
  assertActivationHeight(activationHeight);
  if (fundingHeight !== undefined) assertFundingHeight(fundingHeight, currentHeight);

  // Nodes check whether the transaction is valid in the next block, and treat an unconfirmed UTXO as part of that block
  const nextHeight = currentHeight + 1;
  const spendingTicks = getChainTicks(nextHeight, activationHeight);
  const fundingTicks = getChainTicks(fundingHeight ?? nextHeight, activationHeight);

  return spendingTicks - fundingTicks >= relativeLock * LOCK_UNIT_TICKS;
}

function getChainTicks(blockHeight: number, activationHeight: number): number {
  const tenMinuteBlocks = Math.min(blockHeight, activationHeight);
  const oneMinuteBlocks = blockHeight - tenMinuteBlocks;
  return tenMinuteBlocks * TEN_MINUTE_BLOCK_TICKS + oneMinuteBlocks * ONE_MINUTE_BLOCK_TICKS;
}

function assertHeight(name: string, height: number): void {
  if (Number.isInteger(height) && height >= 0) return;
  throw new Error(`Invalid ${name} ${height}: expected a non-negative integer`);
}

function assertActivationHeight(activationHeight: number): void {
  if (activationHeight === Infinity) return;
  assertHeight('activation height', activationHeight);
}

// Electrum servers report height 0 or -1 for unconfirmed UTXOs, which should not be mistaken for a very old UTXO
function assertFundingHeight(fundingHeight: number, currentHeight: number): void {
  if (Number.isInteger(fundingHeight) && fundingHeight > 0 && fundingHeight <= currentHeight) return;
  throw new Error(
    `Invalid funding height ${fundingHeight}: expected an integer between 1 and the current height ${currentHeight}, or undefined for an unconfirmed UTXO`,
  );
}

function assertRelativeLock(relativeLock: number): void {
  if (Number.isInteger(relativeLock) && relativeLock >= 0 && relativeLock <= RELATIVE_LOCK_MAX) return;
  throw new Error(`Invalid relative lock ${relativeLock}: expected an integer between 0 and ${RELATIVE_LOCK_MAX}`);
}
