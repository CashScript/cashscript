import {
  bigIntToVmNumber,
  createVirtualMachineBch2026,
  encodeDataPush,
  flattenBinArray,
  sha256,
  type AuthenticationProgramBch,
  type Input,
  type Output,
} from '@bitauth/libauth';
import { asmToBytecode, type Artifact } from '@cashscript/utils';
import type { CashtooVmMetrics } from './types.js';

interface SettleEvalResult {
  ok: boolean;
  error?: string;
  opCost: number;
  budget: number;
  instructions: number;
  redeemBytes: number;
}

const CAT_32 = new Uint8Array(32).fill(0xaa);
const CAT_33 = new Uint8Array([...CAT_32, 0x01]);
const PUBKEY_A = new Uint8Array(33).fill(0x02);
const PUBKEY_B = new Uint8Array(33).fill(0x03);
const DELAY_BLOCKS = 10;

// BCH_2026_05 standard limits: max unlocking bytecode and max stack item length are both 10,000 B.
// Cashtoo's settlementHash preimage builds a single stack item of 156 + 55*payouts bytes
// (9,946 B at 178 payouts; 10,001 B at 179), which caps payouts at 178.
const MAX_STANDARD_UNLOCKING_BYTECODE_BYTES = 10_000;
const MAX_STACK_ITEM_BYTES = 10_000;
const MAX_CASHTOO_PREIMAGE_PAYOUTS = 178;

function encodeFixedInt(value: number | bigint, length: number): Uint8Array {
  const vmNum = bigIntToVmNumber(BigInt(value));
  if (vmNum.length > length) {
    throw new Error(`Value ${value} overflows ${length} bytes`);
  }
  const out = new Uint8Array(length);
  out.set(vmNum);
  if (BigInt(value) < 0n) {
    out[vmNum.length - 1] &= 0x7f;
    out[length - 1] |= 0x80;
  }
  return out;
}

function buildRedeemScript(artifact: Artifact): Uint8Array {
  // Constructor parameters pushed in reverse order: pubkeyB, pubkeyA, delay, ledgerTokenCategory
  const ctorOps = [
    encodeDataPush(PUBKEY_B),
    encodeDataPush(PUBKEY_A),
    encodeDataPush(bigIntToVmNumber(BigInt(DELAY_BLOCKS))),
    encodeDataPush(CAT_33),
  ];
  const bodyBytes = asmToBytecode(artifact.bytecode);
  return flattenBinArray([...ctorOps, bodyBytes]);
}

function buildSettleProgram(
  redeemScript: Uint8Array,
  p2sh32Lock: Uint8Array,
  numPayouts: number,
  paddingLength: number,
): AuthenticationProgramBch {
  const m = 1;
  const n = 1 + numPayouts;
  const counter = 1;
  const payoutLock = flattenBinArray([
    Uint8Array.of(0x76, 0xa9, 0x14),
    new Uint8Array(20).fill(0x11),
    Uint8Array.of(0x88, 0xac),
  ]);
  const burnOutput: Output = {
    lockingBytecode: Uint8Array.of(0x6a),
    valueSatoshis: 0n,
    token: {
      category: CAT_32.slice().reverse(),
      amount: 0n,
      nft: { capability: 'mutable', commitment: new Uint8Array() },
    },
  };
  const payouts: Output[] = Array.from({ length: numPayouts }, () => ({
    lockingBytecode: payoutLock,
    valueSatoshis: 1000n,
  }));
  const outputs: Output[] = [burnOutput, ...payouts];
  const pot = BigInt(numPayouts) * 1000n + 5000n;

  const preimageParts: Uint8Array[] = [
    Uint8Array.of(0x02), // TAG_SETTLE
    CAT_33,
    encodeFixedInt(counter, 4),
    encodeFixedInt(m, 4),
    encodeFixedInt(n, 4),
    encodeFixedInt(pot, 9),
    encodeFixedInt(CAT_33.length, 4),
    CAT_33,
  ];

  for (const output of outputs) {
    const oCat = output.token ? CAT_33 : new Uint8Array();
    const oCom = output.token?.nft?.commitment ?? new Uint8Array();
    const oAmt = output.token?.amount ?? 0n;
    preimageParts.push(
      encodeFixedInt(output.valueSatoshis, 9),
      encodeFixedInt(oCat.length, 4),
      oCat,
      encodeFixedInt(oCom.length, 4),
      oCom,
      encodeFixedInt(oAmt, 9),
      encodeFixedInt(output.lockingBytecode.length, 4),
      output.lockingBytecode,
    );
  }

  const digest = sha256.hash(flattenBinArray(preimageParts));
  const commitment = flattenBinArray([encodeFixedInt(counter, 4), digest]);

  // Settle(bytes unused padding, int m, int n), selector 1 -> stack order: n, m, padding, 1, redeemScript
  const unlockingBytecode = flattenBinArray([
    encodeDataPush(bigIntToVmNumber(BigInt(n))),
    encodeDataPush(bigIntToVmNumber(BigInt(m))),
    encodeDataPush(new Uint8Array(paddingLength)),
    encodeDataPush(bigIntToVmNumber(1n)),
    encodeDataPush(redeemScript),
  ]);

  const input: Input = {
    outpointIndex: 0,
    outpointTransactionHash: new Uint8Array(32).fill(0x55),
    sequenceNumber: DELAY_BLOCKS,
    unlockingBytecode,
  };

  return {
    inputIndex: 0,
    sourceOutputs: [
      {
        lockingBytecode: p2sh32Lock,
        valueSatoshis: pot,
        token: {
          category: CAT_32.slice().reverse(),
          amount: 0n,
          nft: { capability: 'mutable', commitment },
        },
      },
    ],
    transaction: {
      version: 2,
      locktime: 0,
      inputs: [input],
      outputs,
    },
  };
}

function verifySettle(
  vm: ReturnType<typeof createVirtualMachineBch2026>,
  redeemScript: Uint8Array,
  p2sh32Lock: Uint8Array,
  numPayouts: number,
  paddingLength: number,
): boolean {
  const program = buildSettleProgram(redeemScript, p2sh32Lock, numPayouts, paddingLength);
  return vm.verify(program) === true;
}

function evaluateSettle(
  vm: ReturnType<typeof createVirtualMachineBch2026>,
  redeemScript: Uint8Array,
  p2sh32Lock: Uint8Array,
  numPayouts: number,
  paddingLength: number,
): SettleEvalResult {
  const program = buildSettleProgram(redeemScript, p2sh32Lock, numPayouts, paddingLength);
  const state = vm.evaluate(program);
  if (typeof state === 'string') {
    const unlockLen = program.transaction.inputs[0].unlockingBytecode.length;
    return {
      ok: false,
      error: state,
      opCost: -1,
      budget: (41 + unlockLen) * 800,
      instructions: -1,
      redeemBytes: redeemScript.length,
    };
  }

  const verified = state.error === undefined ? vm.verify(program) : state.error;
  return {
    ok: state.error === undefined && verified === true,
    error: state.error ?? (verified === true ? undefined : verified),
    opCost: state.metrics.operationCost,
    budget: state.metrics.maximumOperationCost,
    instructions: state.metrics.evaluatedInstructionCount,
    redeemBytes: redeemScript.length,
  };
}

function computeMaxPaddingBytes(redeemScript: Uint8Array, numPayouts: number): number {
  const baseUnlockLen =
    encodeDataPush(bigIntToVmNumber(BigInt(1 + numPayouts))).length +
    encodeDataPush(bigIntToVmNumber(1n)).length +
    encodeDataPush(bigIntToVmNumber(1n)).length +
    encodeDataPush(redeemScript).length;
  const remaining = MAX_STANDARD_UNLOCKING_BYTECODE_BYTES - baseUnlockLen;

  let maxDataLen = 0;
  if (remaining >= 256 + 3) {
    maxDataLen = remaining - 3; // OP_PUSHDATA2 (3-byte prefix)
  } else if (remaining >= 76 + 2) {
    maxDataLen = Math.min(remaining - 2, 255); // OP_PUSHDATA1 (2-byte prefix)
  } else if (remaining >= 1) {
    maxDataLen = Math.min(remaining - 1, 75); // direct push (1-byte prefix)
  }

  return Math.min(maxDataLen, MAX_STACK_ITEM_BYTES);
}

function findMaxUnpaddedPayouts(
  vm: ReturnType<typeof createVirtualMachineBch2026>,
  redeemScript: Uint8Array,
  p2sh32Lock: Uint8Array,
): number {
  let low = 1;
  let high = MAX_CASHTOO_PREIMAGE_PAYOUTS;
  let best = 0;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (verifySettle(vm, redeemScript, p2sh32Lock, mid, 0)) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return best;
}

function findMinPaddingBytes(
  vm: ReturnType<typeof createVirtualMachineBch2026>,
  redeemScript: Uint8Array,
  p2sh32Lock: Uint8Array,
  numPayouts: number,
): number {
  if (verifySettle(vm, redeemScript, p2sh32Lock, numPayouts, 0)) {
    return 0;
  }

  const maxPadding = computeMaxPaddingBytes(redeemScript, numPayouts);
  if (maxPadding < 1 || !verifySettle(vm, redeemScript, p2sh32Lock, numPayouts, maxPadding)) {
    throw new Error(
      `Cashtoo Ledger.Settle (${numPayouts} payouts) failed even at maximum standard padding (${maxPadding} B)`,
    );
  }

  let low = 1;
  let high = maxPadding;
  let best = maxPadding;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (verifySettle(vm, redeemScript, p2sh32Lock, numPayouts, mid)) {
      best = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }

  return best;
}

export function benchmarkCashtooLedgerVm(ledgerArtifact: Artifact): CashtooVmMetrics {
  const vm = createVirtualMachineBch2026(true);
  const redeemScript = buildRedeemScript(ledgerArtifact);
  const p2sh32Lock = flattenBinArray([
    Uint8Array.of(0xaa, 0x20),
    sha256.hash(sha256.hash(redeemScript)),
    Uint8Array.of(0x87),
  ]);

  const run35 = evaluateSettle(vm, redeemScript, p2sh32Lock, 35, 0);
  if (!run35.ok) {
    throw new Error(`Cashtoo Ledger.Settle (35 payouts) failed VM verification: ${run35.error ?? 'unknown error'}`);
  }

  const maxUnpaddedPayouts = findMaxUnpaddedPayouts(vm, redeemScript, p2sh32Lock);
  const payouts178MinPaddingBytes = findMinPaddingBytes(vm, redeemScript, p2sh32Lock, MAX_CASHTOO_PREIMAGE_PAYOUTS);
  const run178 = evaluateSettle(vm, redeemScript, p2sh32Lock, MAX_CASHTOO_PREIMAGE_PAYOUTS, payouts178MinPaddingBytes);
  if (!run178.ok) {
    throw new Error(`Cashtoo Ledger.Settle (178 payouts) failed VM verification: ${run178.error ?? 'unknown error'}`);
  }

  return {
    name: 'Cashtoo Ledger.Settle',
    redeemBytes: run35.redeemBytes,
    payouts35OpCost: run35.opCost,
    payouts35Budget: run35.budget,
    payouts35Instructions: run35.instructions,
    maxUnpaddedPayouts,
    payouts178OpCost: run178.opCost,
    payouts178MinPaddingBytes,
  };
}
