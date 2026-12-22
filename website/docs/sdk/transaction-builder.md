---
title: Transaction Builder
---

The CashScript Transaction Builder uses a two-stage lifecycle to build complex transactions combining multiple smart contracts or basic P2PKH inputs:

1. **`TransactionBuilder` (mutable draft)** — add inputs and outputs, set locktime, calculate change, and estimate transaction size/fees.
2. **[`BuiltTransaction`](#builttransaction) (immutable finalized transaction)** — returned by `transactionBuilder.build()`, snapshotting the signed bytes together with SDK metadata so you can inspect (`hex`, `txid`, `size`, `fee`, `outputsAsUtxos`), debug (`debug()`, `getVmResourceUsage()`, `getBitauthUri()`, `getLibauthTemplate()`), and broadcast (`send()`) the exact same signed transaction without re-signing.

:::info
Defining the inputs and outputs requires careful consideration because the difference in Bitcoin Cash value between in- and outputs is what's paid in transaction fees to the miners.
:::

## Instantiating a transaction builder
```ts
new TransactionBuilder(options: TransactionBuilderOptions)
```

To start, you need to instantiate a transaction builder and pass in a `NetworkProvider` instance and other options.

```ts
interface TransactionBuilderOptions {
  provider: NetworkProvider;
  maximumFeeSatoshis?: bigint;
  maximumFeeSatsPerByte?: number;
  allowImplicitFungibleTokenBurn?: boolean;
}
```

#### Example
```ts
import { ElectrumNetworkProvider, TransactionBuilder, Network } from 'cashscript';

const provider = new ElectrumNetworkProvider(Network.MAINNET);
const transactionBuilder = new TransactionBuilder({ provider });
```

### Constructor Options

#### provider

The `provider` option is used to specify the network provider to use when sending the transaction.

#### maximumFeeSatoshis

The `maximumFeeSatoshis` option is used to specify the maximum fee for the transaction in satoshis. If this fee is exceeded, an error will be thrown when building the transaction.

#### maximumFeeSatsPerByte

The `maximumFeeSatsPerByte` option is used to specify the maximum fee per byte for the transaction. If this fee is exceeded, an error will be thrown when building the transaction.

#### allowImplicitFungibleTokenBurn

The `allowImplicitFungibleTokenBurn` option is used to specify whether implicit burning of fungible tokens is allowed (default: `false`). If this is set to `true`, the transaction builder will not throw an error when burning fungible tokens.

## Transaction Building

### addInput()
```ts
transactionBuilder.addInput(utxo: SpendableUtxo, unlocker: Unlocker, options?: InputOptions): this
```

Adds a single input UTXO to the transaction that can be unlocked using the provided unlocker. The unlocker can be derived from a `SignatureTemplate` or a `Contract` instance's spending functions. The `InputOptions` object can be used to specify the sequence number of the input. The default sequence number is `0xfffffffe` (non-final sequence number).

:::note
It is possible to create [custom unlockers](#custom-unlockers) by implementing the `Unlocker` interface. Most use cases however are covered by the `SignatureTemplate` and `Contract` classes.
:::

#### Example
```ts
import { contract, aliceTemplate, aliceAddress, transactionBuilder } from './somewhere.js';

const contractUtxos = await contract.getUtxos();
const aliceUtxos = await provider.getUtxos(aliceAddress);

transactionBuilder.addInput(contractUtxos[0], contract.unlock.spend());
transactionBuilder.addInput(aliceUtxos[0], aliceTemplate.unlockP2PKH());
```

### addInputs()
```ts
transactionBuilder.addInputs(utxos: SpendableUtxo[], unlocker: Unlocker, options?: InputOptions): this
transactionBuilder.addInputs(utxos: UnlockableUtxo[]): this
```

```ts
interface UnlockableUtxo extends SpendableUtxo {
  unlocker: Unlocker;
  options?: InputOptions;
}
```

Adds a list of input UTXOs, either with a single shared unlocker or with individual unlockers for each UTXO. The `InputOptions` object can be used to specify the sequence number of the inputs. The default sequence number is `0xfffffffe` (non-final sequence number).

#### Example
```ts
import { contract, aliceTemplate, aliceAddress, transactionBuilder } from './somewhere.js';

const contractUtxos = await contract.getUtxos();
const aliceUtxos = await provider.getUtxos(aliceAddress);

// Use a single unlocker for all inputs you're adding at a time
transactionBuilder.addInputs(contractUtxos, contract.unlock.spend());
transactionBuilder.addInputs(aliceUtxos, aliceTemplate.unlockP2PKH());

// Or combine the UTXOs with their unlockers in an array
const unlockableUtxos = [
  { ...contractUtxos[0], unlocker: contract.unlock.spend() },
  { ...aliceUtxos[0], unlocker: aliceTemplate.unlockP2PKH() },
];
transactionBuilder.addInputs(unlockableUtxos);
```

### addOutput() & addOutputs()
```ts
transactionBuilder.addOutput(output: Output): this
transactionBuilder.addOutputs(outputs: Output[]): this
```

Adds a single output or a list of outputs to the transaction. The `to` field in an output can be a string representing a cash address, or a `Uint8Array` representing a locking bytecode. For `P2PKH`, `P2SH20` and `P2SH32` outputs, it is easiest to use the cash address string. For `P2S` outputs, you need to use the locking bytecode.

```ts
interface Output {
  to: string | Uint8Array;
  amount: bigint;
  token?: TokenDetails;
}

interface TokenDetails {
  amount: bigint;
  category: string;
  nft?: {
    capability: 'none' | 'mutable' | 'minting';
    commitment: string;
  };
}
```

#### Example
```ts
import { aliceAddress, bobAddress, transactionBuilder, tokenCategory } from './somewhere.js';

transactionBuilder.addOutput({
  to: aliceAddress,
  amount: 100_000n,
  token: {
    amount: 1000n,
    category: tokenCategory,
  }
});

transactionBuilder.addOutputs([
  { to: aliceAddress, amount: 50_000n },
  { to: bobAddress, amount: 50_000n },
]);
```

### addOpReturnOutput()
```ts
transactionBuilder.addOpReturnOutput(chunks: string[]): this
```

Adds an OP_RETURN output to the transaction with the provided data chunks in string format. If the string is `0x`-prefixed, it is treated as a hex string, and an error is thrown if it is not valid hex. Otherwise it is treated as a UTF-8 string.

#### Example
```ts
// Post "Hello World!" to memo.cash
transactionBuilder.addOpReturnOutput(['0x6d02', 'Hello World!']);
```

### addBchChangeOutputIfNeeded()
```ts
transactionBuilder.addBchChangeOutputIfNeeded(changeOutputOptions: BchChangeOutputOptions): this
```

Adds a change output to the transaction if the transaction has enough funds to cover the transaction fee rate. The `changeOutputOptions` object can be used to specify the fee rate for the change output. Note that this is only for BCH change. Use `addTokenChangeOutputIfNeeded()` to add a fungible token change output.

After a BCH change output has been added, no more inputs or outputs can be added to the transaction. This is enforced by the SDK to prevent accidentally invalidating the change calculation.

```ts
interface BchChangeOutputOptions {
  to: string | Uint8Array;
  feeRate: number;
}
```

### addTokenChangeOutputIfNeeded()
```ts
transactionBuilder.addTokenChangeOutputIfNeeded(changeOutputOptions: TokenChangeOutputOptions): this
```

For the configured fungible token category, adds a single change output to the configured token address. The change output is given the dust-minimum BCH amount, so this method should be called before `addBchChangeOutputIfNeeded()`. NFT inputs are not handled by this method; if you need to keep an NFT, add an explicit output for it.

After a token change output for a category has been added, no more inputs or outputs with that token category can be added to the transaction. This is enforced by the SDK to prevent accidentally invalidating the change calculation.

```ts
interface TokenChangeOutputOptions {
  category: string;
  to: string | Uint8Array;
}
```

### setLocktime()
```ts
transactionBuilder.setLocktime(locktime: number): this
```

Sets the locktime for the transaction to set a transaction-level absolute timelock (see [Timelock documentation][bitcoin-wiki-timelocks] for more information). The locktime can be set to a specific block height or a unix timestamp.

#### Example
```ts
// Set locktime one day from now
transactionBuilder.setLocktime(Math.floor(Date.now() / 1000) + 24 * 60 * 60);
```

### getTransactionSize()
```ts
transactionBuilder.getTransactionSize(): bigint
```

Returns the size of the transaction in bytes.

#### Example
```ts
const transactionSize = transactionBuilder.getTransactionSize();
console.log(`Transaction size: ${transactionSize} bytes`);
```

### calculateTransactionFee()
```ts
transactionBuilder.calculateTransactionFee(): { feeSats: bigint, feeSatsPerByte: number }
```

Calculates the transaction fee in satoshis and the fee per byte.

#### Example
```ts
const { feeSats, feeSatsPerByte } = transactionBuilder.calculateTransactionFee();
console.log(`Transaction fee: ${feeSats} satoshis (${feeSatsPerByte} sats/byte)`);
```

## Finalizing the Draft

### build()
```ts
transactionBuilder.build(): BuiltTransaction
```

Validates the draft (inputs, outputs, fee caps, minimum fee rate, transaction size, unlocking bytecode size, implicit fungible token burn), signs each input once, and returns an immutable [`BuiltTransaction`](#builttransaction) snapshot.

`build()` rejects drafts that contain placeholder unlockers or placeholder signatures (throwing a `PlaceholderUnlockerError`); use [`generateWcTransactionObject()`](#generatewctransactionobject) for unsigned WalletConnect drafts instead. Further mutations on the `TransactionBuilder` do not affect previously built `BuiltTransaction` instances.

#### Example
```ts
import { aliceTemplate, aliceAddress, bobAddress, contract, provider } from './somewhere.js';

const contractUtxos = await contract.getUtxos();
const aliceUtxos = await provider.getUtxos(aliceAddress);
const maximumFeeSatoshis = 1000n;

const tx = new TransactionBuilder({ provider, maximumFeeSatoshis })
  .addInput(contractUtxos[0], contract.unlock.spend(aliceTemplate, 1000n))
  .addInput(aliceUtxos[0], aliceTemplate.unlockP2PKH())
  .addOutput({ to: bobAddress, amount: 100_000n })
  .addOpReturnOutput(['0x6d02', 'Hello World!'])
  .build();

console.log(tx.txid, tx.fee, tx.hex);
```

### generateWcTransactionObject()
```ts
transactionBuilder.generateWcTransactionObject(options?: WcTransactionOptions): WcTransactionObject
```

Generates a `WcTransactionObject` that can be used to sign a transaction with a WalletConnect client. Supports placeholders (`placeholderP2PKHUnlocker`, `placeholderSignature` and `placeholderPublicKey`) for inputs that the connected wallet will sign. It accepts an optional `WcTransactionOptions` object to customize the transaction object with custom `broadcast` and `userPrompt` properties.

```ts
import type { TransactionCommon, Input, Output } from '@bitauth/libauth';
import type { AbiFunction, Artifact } from 'cashscript';

interface WcTransactionOptions {
  broadcast?: boolean;
  userPrompt?: string;
}

interface WcTransactionObject {
  transaction: TransactionCommon;
  sourceOutputs: WcSourceOutput[];
  broadcast?: boolean;
  userPrompt?: string;
}

type WcSourceOutput = Input & Output & WcContractInfo;

interface WcContractInfo {
  contract?: {
    abiFunction: AbiFunction;
    redeemScript: Uint8Array;
    artifact: Partial<Artifact>;
  }
}
```

:::tip
See the [WalletConnect guide](/docs/guides/walletconnect) for more information on how to use the `WcTransactionObject` with a WalletConnect client.
:::

#### Example
```ts
import { aliceAddress, contract, provider, signWcTransaction } from './somewhere.js';
import { TransactionBuilder, placeholderP2PKHUnlocker, placeholderPublicKey, placeholderSignature } from 'cashscript';

const contractUtxos = await contract.getUtxos();
const aliceUtxos = await provider.getUtxos(aliceAddress);

// Use placeholder variables which will be replaced by the user's wallet when signing the transaction with WalletConnect
const placeholderUnlocker = placeholderP2PKHUnlocker(aliceAddress);
const placeholderPubKey = placeholderPublicKey();
const placeholderSig = placeholderSignature();

// use the CashScript SDK to construct a transaction
const transactionBuilder = new TransactionBuilder({ provider })
  .addInput(contractUtxos[0], contract.unlock.spend(placeholderPubKey, placeholderSig))
  .addInput(aliceUtxos[0], placeholderUnlocker)
  .addOutput({ to: aliceAddress, amount: 100_000n });

// Generate WalletConnect transaction object with custom 'broadcast' and 'userPrompt' options
const wcTransactionObj = transactionBuilder.generateWcTransactionObject({
  broadcast: true,
  userPrompt: "Example Contract transaction",
});

// Pass wcTransactionObj to WalletConnect client (see WalletConnect guide for more details)
const signResult = await signWcTransaction(wcTransactionObj);
```

## BuiltTransaction

A `BuiltTransaction` is the immutable, signed transaction returned by `transactionBuilder.build()`. Because it snapshots the signed transaction bytes together with the SDK metadata (inputs, outputs, unlockers, source outputs, and provider), you can inspect, debug, chain, and broadcast the exact same signed transaction without re-signing.

### Properties

| Property | Type | Description |
| --- | --- | --- |
| `hex` | `string` | Signed transaction encoded as a lowercase hex string. |
| `txid` | `string` | Transaction ID (64-character lowercase hex, display byte order). |
| `size` | `number` | Encoded transaction size in bytes. |
| `fee` | `bigint` | Transaction fee in satoshis (`totalInputs - totalOutputs`). |
| `locktime` | `number` | Absolute `nLockTime` of the transaction. |
| `inputs` | `readonly UnlockableUtxo[]` | Frozen snapshot of the spent input UTXOs and their unlockers. |
| `outputs` | `readonly Output[]` | Frozen snapshot of the transaction outputs. |
| `outputsAsUtxos` | `SpendableUtxo[]` | Spendable outputs as `SpendableUtxo` objects (excluding `OP_RETURN` outputs while preserving `vout` indices). Useful for chaining transactions before broadcast. |
| `provider` | `NetworkProvider` | Network provider used to broadcast the transaction and determine the VM target for debugging. |

#### Chaining Example
```ts
const tx1 = builder1.build();
const [nextUtxo] = tx1.outputsAsUtxos;

const tx2 = new TransactionBuilder({ provider })
  .addInput(nextUtxo, aliceUnlocker)
  .addOutput({ to: bobAddress, amount: 7_000n })
  .build();

await tx1.send();
await tx2.send();
```

### send()
```ts
async tx.send(): Promise<BuiltTransaction>
```

Evaluates the transaction locally with `debug()` (so failing `require` statements surface with descriptive messages before broadcast) and broadcasts `tx.hex` via the configured `NetworkProvider`. Resolves with the same `BuiltTransaction` instance.

#### Example
```ts
import { aliceTemplate, aliceAddress, bobAddress, contract, provider } from './somewhere.js';

const contractUtxos = await contract.getUtxos();
const aliceUtxos = await provider.getUtxos(aliceAddress);
const maximumFeeSatoshis = 1000n;

// One-shot build and send
const tx = await new TransactionBuilder({ provider, maximumFeeSatoshis })
  .addInput(contractUtxos[0], contract.unlock.spend(aliceTemplate, 1000n))
  .addInput(aliceUtxos[0], aliceTemplate.unlockP2PKH())
  .addOutput({ to: bobAddress, amount: 100_000n })
  .addOpReturnOutput(['0x6d02', 'Hello World!'])
  .build()
  .send();

console.log(tx.txid, tx.fee);
```

### debug()
```ts
tx.debug(): Array<DebugResult>
```

Evaluates each input locally against the BCH VM without broadcasting and returns an array of execution traces (one per input, indexed by input index), showing any `console.log` output and throwing descriptive `require` or VM error messages if evaluation fails.

### getBitauthUri()
```ts
tx.getBitauthUri(options?: BitauthTemplateOptions): string
```

```ts
interface BitauthTemplateOptions {
  includePrivateKeys?: boolean;
}
```

If you prefer a lower-level debugging experience, you can call `getBitauthUri()` on the built transaction. This returns a URI that can be opened in the BitAuth IDE. This URI is also displayed in the console whenever a transaction fails.
You can read more about debugging transactions on the [debugging page](/docs/guides/debugging).

By default, contract `SignatureTemplate` arguments are exported as hardcoded signatures rather than private keys. Pass `{ includePrivateKeys: true }` if you want BitAuth IDE to re-sign the transaction as you edit bytecode.

:::caution
Do not enable `includePrivateKeys` for mainnet transactions using real private keys, as those private keys will be exposed in the BitAuth URI and transmitted to BitAuth IDE.
:::

### getLibauthTemplate()
```ts
tx.getLibauthTemplate(options?: BitauthTemplateOptions): WalletTemplate
```

Returns the libauth `WalletTemplate` describing this transaction, useful for exporting to external libauth-compatible tooling. Accepts the same `BitauthTemplateOptions` as `getBitauthUri()`.

### getVmResourceUsage()
```ts
tx.getVmResourceUsage(verbose: boolean = false): Array<VmResourceUsage>
```

The `getVmResourceUsage()` function allows you to get the VM resource usage for the built transaction. This can be useful for debugging and optimization. The VM resource usage is calculated for each input individually so the result is an array of `VmResourceUsage` results corresponding to each of the transaction inputs.

Inputs that exceed their operation cost, hashing, or signature check budgets are still measured (up to the maximum achievable within the unlocking bytecode size limit) and reported against their real limits, so you can see how far over budget an input is and how many additional bytes of `unused` padding are needed (`requiredPaddingBytes`). Other failures (such as a failing `require` or exceeding a non-scalable VM limit) still throw as usual.

```ts
interface VmResourceUsage {
  arithmeticCost: number;
  definedFunctions: number;
  hashDigestIterations: number;
  maximumOperationCost: number;
  maximumHashDigestIterations: number;
  maximumSignatureCheckCount: number;
  densityControlLength: number;
  operationCost: number;
  signatureCheckCount: number;
  requiredPaddingBytes: number;
}
```

The verbose mode also logs the VM resource usage for each input as a table to the console:

```
VM Resource usage by inputs:
┌─────────┬─────────────────────────────────────────────────┬─────┬──────────────────────────┬───────────┬──────────┐
│ (index) │ Contract - Function                             │ Ops │ Op Cost Budget Usage     │ SigChecks │ Hashes   │
├─────────┼─────────────────────────────────────────────────┼─────┼──────────────────────────┼───────────┼──────────┤
│ 0       │ 'SingleFunction - test_require_single_function' │ 7   │ '1,155 / 36,000 (3%)'    │ '0 / 1'   │ '2 / 22' │
│ 1       │ 'ZeroHandling - test_zero_handling'             │ 13  │ '1,760 / 40,800 (4%)'    │ '0 / 1'   │ '2 / 25' │
│ 2       │ 'P2PKH Input'                                   │ 7   │ '28,217 / 112,800 (25%)' │ '1 / 3'   │ '7 / 70' │
└─────────┴─────────────────────────────────────────────────┴─────┴──────────────────────────┴───────────┴──────────┘
```

When one or more inputs exceed their budget, the table shows the usage above 100% and includes a `Required Padding` column:

```
VM Resource usage by inputs:
┌─────────┬─────────────────────┬───────┬──────────────────────────────┬───────────┬──────────┬──────────────────┐
│ (index) │ Contract - Function │ Ops   │ Op Cost Budget Usage         │ SigChecks │ Hashes   │ Required Padding │
├─────────┼─────────────────────┼───────┼──────────────────────────────┼───────────┼──────────┼──────────────────┤
│ 0       │ 'C - spend'         │ 46037 │ '4,828,339 / 64,800 (7451%)' │ '0 / 2'   │ '2 / 40' │ '5,962 bytes'    │
│ 1       │ 'P2PKH Input'       │ 7     │ '28,217 / 112,800 (25%)'     │ '1 / 3'   │ '7 / 70' │ '0 bytes'        │
└─────────┴─────────────────────┴───────┴──────────────────────────────┴───────────┴──────────┴──────────────────┘
```

## Transaction errors

When sending a transaction, the CashScript SDK will throw an error if the transaction fails. If you are using an artifact compiled with `cashc@0.10.0` or later, the error will be of the type `FailedRequireError` or `FailedTransactionEvaluationError`. In case of a `FailedRequireError`, the error will refer to the corresponding `require` statement in the contract code so you know where your contract failed. If you want more information about the underlying error, you can check the `libauthErrorMessage` property of the error.

```ts
interface FailedRequireError {
  message: string;
  artifact: Artifact;
  failingInstructionPointer: number;
  requireStatement: { ip: number, line: number, message?: string };
  inputIndex: number;
  bitauthUri: string;
  libauthErrorMessage?: string;
}
```

If you are using an artifact compiled with an older version of `cashc`, or if a custom unlocker input fails, the error will always be of the type `FailedTransactionError`. In this case, you can use the `reason` property of the error to determine the reason for the failure. For custom unlocker inputs the error also has an `inputIndex` property.

## Custom Unlockers

To spend a UTXO whose locking script does not come from a `Contract` artifact (e.g. a hand-written script), you can pass a custom `Unlocker` to [`addInput()`](#addinput) or [`addInputs()`](#addinputs):

```ts
interface Unlocker {
  generateUnlockingBytecode: (options: GenerateUnlockingBytecodeOptions) => Uint8Array;
}

interface GenerateUnlockingBytecodeOptions {
  transaction: Transaction;
  sourceOutputs: LibauthOutput[];
  inputIndex: number;
  usePlaceholderSignatures?: boolean;
}
```

When `usePlaceholderSignatures` is `true`, the TransactionBuilder is estimating transaction size for [`addBchChangeOutputIfNeeded()`](#addbchchangeoutputifneeded). Because ECDSA signatures vary in length, a custom unlocker that uses them should return placeholder signatures using [`SignatureTemplate.generatePlaceholderSignature()`][SignatureTemplate]; otherwise the fee can end up slightly below `feeRate` and trigger a `TransactionFeePerByteTooLowError`.

#### Example
```ts
import { type Unlocker } from 'cashscript';
import { scriptToBytecode } from '@cashscript/utils';
import { secret } from './somewhere.js';

// Unlocks a hand-written hash lock (OP_SHA256 <hash> OP_EQUAL)
const customUnlocker: Unlocker = {
  generateUnlockingBytecode: () => scriptToBytecode([secret]),
};
```

:::note
Transactions with custom unlockers can be debugged and sent like any other transaction, but `getBitauthUri()` and `getLibauthTemplate()` throw an error for them.
:::

[bitcoin-wiki-timelocks]: https://en.bitcoin.it/wiki/Timelock
[SignatureTemplate]: /docs/sdk/signature-templates
