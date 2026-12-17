---
title: Transaction Utilities
---

When building transactions using the CashScript SDK, there are certain actions that are not directly involved with transaction building, but are still useful to have available. This is the purpose of the Transaction Utilities.

## Gathering UTXOs

Often when building transactions, you need to gather UTXOs from a list of UTXOs until the required (token or BCH) amount is reached. This is the purpose of the `gatherBchUtxos()` and `gatherFungibleTokenUtxos()` functions.

### interface GatherUtxosResult
```ts
interface GatherUtxosResult {
  utxos: Utxo[];
  totalAmount: bigint;
}
```

### gatherBchUtxos()
```ts
gatherBchUtxos(utxos: Utxo[], amount: bigint): GatherUtxosResult
```

Gathers BCH UTXOs from a list of UTXOs until the required amount is reached. Throws an `InsufficientFundsError` (with `required`, `available`, and `shortfall`) if the provided UTXOs do not cover `amount`.

#### Example
```ts
const { utxos, totalAmount } = gatherBchUtxos(utxos, 100000n);
```

### gatherFungibleTokenUtxos()
```ts
gatherFungibleTokenUtxos(utxos: Utxo[], tokenCategory: string, amount: bigint): GatherUtxosResult
```

Gathers fungible token UTXOs from a list of UTXOs until the required amount is reached. Throws an `InsufficientFundsError` (with `required`, `available`, `shortfall`, and `tokenCategory`) if the provided UTXOs do not cover `amount`.

#### Example
```ts
const { utxos, totalAmount } = gatherFungibleTokenUtxos(utxos, tokenCategory, 1000n);
```

## Calculating Dust

### calculateDust()
```ts
calculateDust(output: Omit<Output, 'amount'> & { amount?: bigint }): bigint
```

Returns the minimum standard satoshi amount (dust threshold) required for an output. Because the satoshi amount is always encoded as 8 bytes, `amount` is optional.

#### Example
```ts
import { calculateDust } from 'cashscript';

const minSats = calculateDust({ to: aliceTokenAddress, token: { category, amount: 1000n } });
```

## Chaining & Inspecting Encoded Transactions

For transactions built with `TransactionBuilder`, the returned [`BuiltTransaction`](/docs/sdk/transaction-builder#builttransaction) already exposes `tx.txid` and `tx.outputsAsUtxos` directly. When working with raw encoded transactions originating outside `TransactionBuilder` — such as from `NetworkProvider.getRawTransaction()` or an externally signed WalletConnect transaction — you can derive the transaction ID and spendable outputs using `toTxid()` and `getOutputsAsUtxos()`.

### toTxid()
```ts
toTxid(tx: string | Uint8Array): string
```

Computes the transaction ID (lowercase hex, display byte order) of an encoded transaction. Throws if `tx` is not a valid encoded transaction.

### getOutputsAsUtxos()
```ts
getOutputsAsUtxos(tx: string | Uint8Array): SpendableUtxo[]
```

Extracts the spendable outputs of an encoded transaction as `SpendableUtxo` objects (with `txid`, original `vout`, `satoshis`, `lockingBytecode`, and optional `token`). Unspendable `OP_RETURN` outputs are excluded while preserving the original `vout` indices of the remaining outputs. Throws if `tx` is not a valid encoded transaction.

#### Example
```ts
import { TransactionBuilder, toTxid, getOutputsAsUtxos } from 'cashscript';

// Raw hex from a provider or WalletConnect wallet
const rawTxHex = await provider.getRawTransaction(someTxid);
const txid = toTxid(rawTxHex);
const [utxo] = getOutputsAsUtxos(rawTxHex);

const nextTx = new TransactionBuilder({ provider })
  .addInput(utxo, aliceUnlocker)
  .addOutput({ to: bobAddress, amount: 7_000n })
  .build();
```

## Encoding & Decoding Fixed-Size Integers

Smart contracts commonly pack integer state into fixed-width byte fields (such as NFT commitments or signed oracle messages) using CashScript casts like `bytes4(value)` or `bytes8(value)`. These helpers from `@cashscript/utils` (also available via `utils` from `cashscript`) encode and decode `bigint` values using the same little-endian sign-magnitude VM number format, padded to an exact byte length.

### encodeIntAsFixedBytes()
```ts
encodeIntAsFixedBytes(int: bigint, byteLength: number): Uint8Array
```

Encodes a `bigint` as a fixed-width VM number padded to `byteLength` bytes. Throws if the minimally encoded value exceeds `byteLength` bytes.

### decodeIntFromFixedBytes()
```ts
decodeIntFromFixedBytes(encodedInt: Uint8Array, byteLength?: number): bigint
```

Decodes a fixed-width VM number `Uint8Array` back into a `bigint` without requiring minimal encoding (unlike `decodeInt()`, which rejects padded values). When `byteLength` is provided, throws if `encodedInt.length !== byteLength`.

#### Example
```ts
import { binToHex, hexToBin } from '@bitauth/libauth';
import { decodeIntFromFixedBytes, encodeIntAsFixedBytes } from '@cashscript/utils';
// Or: import { utils } from 'cashscript';

// Read an 8-byte integer from an NFT commitment and increment it
const currentTotal = decodeIntFromFixedBytes(hexToBin(utxo.token.nft.commitment), 8);
const nextCommitment = binToHex(encodeIntAsFixedBytes(currentTotal + 50_000n, 8));
```
