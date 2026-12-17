import { binToHex, decodeTransaction, hexToBin, isHex, Transaction as LibauthTransaction } from '@bitauth/libauth';
import { hash256, Op } from '@cashscript/utils';
import { SpendableUtxo, Utxo } from './interfaces.js';
import { InsufficientFundsError } from './Errors.js';
import { isFungibleTokenUtxo, isNonTokenUtxo, libauthOutputToSpendableUtxo } from './utils.js';

/**
 * Result of `gatherBchUtxos` and `gatherFungibleTokenUtxos`: the selected UTXOs and the total
 * amount they cover (satoshis for BCH, token amount for fungible tokens).
 */
export interface GatherUtxosResult<U extends Utxo = Utxo> {
  utxos: U[];
  totalAmount: bigint;
}

/**
 * Select non-token UTXOs from the provided list, largest-first, until the requested amount of
 * satoshis is covered.
 *
 * @param utxos - UTXOs to choose from. Token UTXOs are ignored.
 * @param amount - The minimum total satoshis that the selected UTXOs must cover.
 * @returns The selected UTXOs and their cumulative satoshi amount.
 * @throws If the available non-token UTXOs do not cover the requested amount.
 */
export function gatherBchUtxos<U extends Utxo>(utxos: U[], amount: bigint): GatherUtxosResult<U> {
  const sortedBchUtxos = utxos.filter(isNonTokenUtxo).toSorted((a, b) => compareBigIntDesc(a.satoshis, b.satoshis));

  const targetUtxos: U[] = [];
  let total = 0n;

  for (const utxo of sortedBchUtxos) {
    if (total >= amount) break;
    total += utxo.satoshis;
    targetUtxos.push(utxo);
  }

  if (total < amount) {
    throw new InsufficientFundsError(amount, total);
  }

  return { utxos: targetUtxos, totalAmount: total };
}

/**
 * Select fungible token UTXOs (for a specific token category) from the provided list,
 * largest-first, until the requested token amount is covered. NFT UTXOs are ignored.
 *
 * @param utxos - UTXOs to choose from.
 * @param tokenCategory - The hex-encoded token category to filter on.
 * @param amount - The minimum total token amount that the selected UTXOs must cover.
 * @returns The selected UTXOs and their cumulative token amount.
 * @throws If the available fungible token UTXOs do not cover the requested amount.
 */
export function gatherFungibleTokenUtxos<U extends Utxo>(
  utxos: U[],
  tokenCategory: string,
  amount: bigint,
): GatherUtxosResult<U> {
  const sortedTokenUtxos = utxos
    .filter((utxo) => isFungibleTokenUtxo(utxo) && utxo.token!.category.toLowerCase() === tokenCategory.toLowerCase())
    .toSorted((a, b) => compareBigIntDesc(a.token!.amount, b.token!.amount));

  const targetUtxos: U[] = [];
  let total = 0n;

  for (const utxo of sortedTokenUtxos) {
    if (total >= amount) break;
    total += utxo.token!.amount;
    targetUtxos.push(utxo);
  }

  if (total < amount) {
    throw new InsufficientFundsError(amount, total, tokenCategory);
  }

  return { utxos: targetUtxos, totalAmount: total };
}

/**
 * Compute the transaction ID (lowercase hex, display byte order) of an encoded transaction.
 *
 * @param tx - The raw transaction as a hex string or `Uint8Array` (e.g. from `NetworkProvider.getRawTransaction()`
 *   or an externally signed WalletConnect transaction).
 * @returns The transaction ID as a 64-character hex string.
 * @throws If `tx` is not a valid encoded transaction.
 */
export function toTxid(tx: string | Uint8Array): string {
  const { bytes } = parseRawTransaction(tx);
  return computeTxid(bytes);
}

/**
 * Extract the spendable outputs of an encoded transaction as `SpendableUtxo` objects (with the
 * computed `txid`, original `vout`, `satoshis`, `lockingBytecode`, and optional `token`).
 * Unspendable `OP_RETURN` outputs are excluded while preserving the original `vout` indices of
 * remaining outputs. Useful for chaining transactions before broadcast or spending outputs from
 * externally signed or fetched transactions.
 *
 * @param tx - The raw transaction as a hex string or `Uint8Array` (e.g. from `NetworkProvider.getRawTransaction()`
 *   or an externally signed WalletConnect transaction).
 * @returns The spendable outputs as `SpendableUtxo` objects.
 * @throws If `tx` is not a valid encoded transaction.
 */
export function getOutputsAsUtxos(tx: string | Uint8Array): SpendableUtxo[] {
  const { transaction, bytes } = parseRawTransaction(tx);
  const txid = computeTxid(bytes);

  return extractOutputsAsUtxos(transaction, txid);
}

export function computeTxid(bytes: Uint8Array): string {
  return binToHex(hash256(bytes).reverse());
}

export function extractOutputsAsUtxos(transaction: LibauthTransaction, txid: string): SpendableUtxo[] {
  return transaction.outputs.flatMap((output, vout) =>
    output.lockingBytecode[0] === Op.OP_RETURN ? [] : [libauthOutputToSpendableUtxo(output, txid, vout)],
  );
}

function parseRawTransaction(tx: string | Uint8Array): { transaction: LibauthTransaction; bytes: Uint8Array } {
  if (typeof tx === 'string' && !isHex(tx)) {
    throw new Error('Invalid transaction hex');
  }

  const bytes = typeof tx === 'string' ? hexToBin(tx) : tx;
  const decoded = decodeTransaction(bytes);
  if (typeof decoded === 'string') {
    throw new Error(`Invalid transaction: ${decoded}`);
  }

  return { transaction: decoded, bytes };
}

function compareBigIntDesc(a: bigint, b: bigint): number {
  if (b > a) return 1;
  if (b < a) return -1;
  return 0;
}
