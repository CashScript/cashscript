import { Utxo } from './interfaces.js';
import { isFungibleTokenUtxo, isNonTokenUtxo } from './utils.js';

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
    throw new Error('Not enough funds to cover the required amount');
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
    throw new Error('Not enough fungible tokens to cover the required amount');
  }

  return { utxos: targetUtxos, totalAmount: total };
}

function compareBigIntDesc(a: bigint, b: bigint): number {
  if (b > a) return 1;
  if (b < a) return -1;
  return 0;
}
