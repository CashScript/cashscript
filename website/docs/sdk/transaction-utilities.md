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
