// The nLockTime and nSequence rows of the vectors for CHIP-2025-03 (Faster Blocks for Bitcoin Cash), from:
// https://gitlab.com/0353F40E/fablous/-/blob/master/tests/timelock/timelock.json
//
// Every block is listed with whether a transaction with this lock is valid in it. The mempool rows (`tip`) are included as
// the block after the tip. Not included, because the lock height helpers do not handle them: coinbase transactions and
// coinbase maturity, time-based locktimes, inputs with a final sequence number (which disables the locktime), the schedule
// with several activations, block 0, and blocks before the funding block.

interface LockVector {
  name: string;
  activationHeight: number;
  blocks: Array<[block: number, isValid: boolean]>;
}

export const locktimeVectors: Array<LockVector & { lockTime: number }> = [
  {
    name: 'lock_escape_zero',
    activationHeight: 1_000_000,
    lockTime: 0,
    blocks: [
      [1, true],
    ],
  },
  {
    name: 'lock_pre_L1',
    activationHeight: Infinity,
    lockTime: 1,
    blocks: [
      [1, false],
      [2, true],
    ],
  },
  {
    name: 'lock_pre_L100',
    activationHeight: Infinity,
    lockTime: 100,
    blocks: [
      [100, false],
      [101, true],
    ],
  },
  {
    name: 'lock_post_doc',
    activationHeight: 1_000_000,
    lockTime: 1_000_011,
    blocks: [
      [1_000_110, false],
      [1_000_111, true],
    ],
  },
  {
    name: 'lock_post_600grid',
    activationHeight: 1_000_000,
    lockTime: 1_000_010,
    blocks: [
      [1_000_100, false],
      [1_000_101, true],
    ],
  },
  {
    name: 'lock_post_Ha',
    activationHeight: 1_000_000,
    lockTime: 1_000_000,
    blocks: [
      [1_000_000, false],
      [1_000_001, true],
    ],
  },
  {
    name: 'lock_post_pre_Ha',
    activationHeight: 1_000_000,
    lockTime: 999_999,
    blocks: [
      [999_999, false],
      [1_000_000, true],
    ],
  },
  {
    name: 'lock_noncoinbase_bip54_twin',
    activationHeight: 1_000_000,
    lockTime: 1_000_001,
    blocks: [
      [1_000_002, false],
      [1_000_010, false],
      [1_000_011, true],
    ],
  },
  {
    name: 'lock_height_mode_max',
    activationHeight: Infinity,
    lockTime: 499_999_999,
    blocks: [
      [1_000_000, false],
      [499_999_999, false],
      [500_000_000, true],
    ],
  },
];

export const sequenceVectors: Array<LockVector & { relativeLock: number; fundingHeight: number }> = [
  {
    name: 'seq_pre_n1_c100',
    activationHeight: Infinity,
    relativeLock: 1,
    fundingHeight: 100,
    blocks: [
      [100, false],
      [101, true],
    ],
  },
  {
    name: 'seq_pre_n6_c100',
    activationHeight: Infinity,
    relativeLock: 6,
    fundingHeight: 100,
    blocks: [
      [105, false],
      [106, true],
    ],
  },
  {
    name: 'seq_post_fund_Ha_n1',
    activationHeight: 1_000_000,
    relativeLock: 1,
    fundingHeight: 1_000_000,
    blocks: [
      [1_000_001, false],
      [1_000_009, false],
      [1_000_010, true],
    ],
  },
  {
    name: 'seq_post_n1_c1000010',
    activationHeight: 1_000_000,
    relativeLock: 1,
    fundingHeight: 1_000_010,
    blocks: [
      [1_000_019, false],
      [1_000_020, true],
    ],
  },
  {
    name: 'seq_post_straddle',
    activationHeight: 1_000_000,
    relativeLock: 10,
    fundingHeight: 999_990,
    blocks: [
      [999_999, false],
      [1_000_000, true],
    ],
  },
  {
    name: 'seq_post_n0_fund_Ha',
    activationHeight: 1_000_000,
    relativeLock: 0,
    fundingHeight: 1_000_000,
    blocks: [
      [1_000_000, true],
      [1_000_001, true],
    ],
  },
  {
    name: 'seq_post_cross_Ha_n2',
    activationHeight: 1_000_000,
    relativeLock: 2,
    fundingHeight: 999_999,
    blocks: [
      [1_000_000, false],
      [1_000_001, false],
      [1_000_009, false],
      [1_000_010, true],
    ],
  },
];
