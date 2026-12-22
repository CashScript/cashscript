---
title: Migration Notes
---

## v0.14 to v0.15

### CashScript SDK

#### TransactionBuilder split into mutable draft and immutable BuiltTransaction

`TransactionBuilder` is now strictly responsible for assembling and estimating an unfinished transaction, while `TransactionBuilder.build()` returns an immutable `BuiltTransaction` snapshot that owns all finalized transaction operations (`send()`, `debug()`, `getVmResourceUsage()`, `getBitauthUri()`, `getLibauthTemplate()`).

Because `BuiltTransaction` snapshots the signed bytes alongside SDK metadata, inspecting, debugging, and broadcasting a transaction all operate on the exact same signed bytes without re-signing.

```ts
// before
const txDetails = await new TransactionBuilder({ provider })
  .addInput(utxo, unlocker)
  .addOutput({ to: bobAddress, amount: 10_000n })
  .send();

// after (one-shot)
const tx = await new TransactionBuilder({ provider })
  .addInput(utxo, unlocker)
  .addOutput({ to: bobAddress, amount: 10_000n })
  .build()
  .send();

// after (inspect, debug, and broadcast the same signed transaction)
const builtTx = builder.build();
builtTx.debug();
console.log(builtTx.txid, builtTx.fee, builtTx.size);
await builtTx.send();
```

If you previously called `builder.build()` to obtain the raw transaction hex string, read `tx.hex` from the returned `BuiltTransaction` instead:

```ts
// before
const txHex = builder.build();

// after
const tx = builder.build();
const txHex = tx.hex;
```

Note that because `build()` is synchronous, build-time validation errors (fee caps, minimum fee rate, implicit fungible token burn, missing inputs/outputs, or placeholders) now throw synchronously when calling `builder.build()` rather than rejecting the Promise returned by `send()`. If you previously caught build-time errors with `.send().catch(...)` or `await expect(builder.send()).rejects.toThrow(...)`, catch them around `builder.build()` instead.

#### send() returns BuiltTransaction instead of TransactionDetails

`BuiltTransaction.send()` now broadcasts `tx.hex` and resolves directly with the `BuiltTransaction` instance, instead of polling `provider.getRawTransaction()` to return a `TransactionDetails` object. The `TransactionDetails` interface and the `send(true)` raw-hex overload have been removed.

```ts
// before
const txDetails = await builder.send();
console.log(txDetails.txid, txDetails.hex);

const rawHex = await builder.send(true);

// after
const tx = await builder.build().send();
console.log(tx.txid, tx.hex);
```

Note that `BuiltTransaction.inputs` and `BuiltTransaction.outputs` expose the CashScript SDK `UnlockableUtxo` and `Output` snapshots (and `BuiltTransaction.outputsAsUtxos` exposes spendable `SpendableUtxo`s directly), rather than libauth's decoded `Transaction` fields. If you need libauth's decoded transaction structure, decode `tx.hex` with `decodeTransactionUnsafe(hexToBin(tx.hex))`.

#### Placeholders rejected by build()

`TransactionBuilder.build()` now throws a `PlaceholderUnlockerError` if any input uses a placeholder unlocker (such as `placeholderP2PKHUnlocker()`) or passes a `placeholderSignature()` to a contract function. Use `TransactionBuilder.generateWcTransactionObject()` for unsigned WalletConnect drafts instead — `getTransactionSize()`, `calculateTransactionFee()`, and `addBchChangeOutputIfNeeded()` continue to support placeholders on the draft builder.

#### Vitest / Jest matchers expect BuiltTransaction

Because `debug()` moved from `TransactionBuilder` to `BuiltTransaction`, the `cashscript/vitest` and `cashscript/jest` matchers (`toLog`, `toFailRequire`, `toFailRequireWith`) now expect a `BuiltTransaction`. Call `.build()` before passing the transaction to `expect(...)`:

```ts
// before
const transaction = new TransactionBuilder({ provider })
  .addInput(contractUtxo, contract.unlock.spend(1000n))
  .addOutput({ to: contract.address, amount: 10_000n });

expect(transaction).toLog('passed parameter: 1000');
expect(transaction).not.toFailRequire();

// after
const transaction = new TransactionBuilder({ provider })
  .addInput(contractUtxo, contract.unlock.spend(1000n))
  .addOutput({ to: contract.address, amount: 10_000n })
  .build();

expect(transaction).toLog('passed parameter: 1000');
expect(transaction).not.toFailRequire();
```

Passing an unbuilt `TransactionBuilder` to these matchers throws a `TypeError` rather than silently treating the missing `debug()` method as a require failure.

## v0.13 to v0.14

### CashScript SDK

#### SignatureTemplate

The `getHashType()`, `getPublicKey()` and `getSignatureAlgorithm()` are now simple `sighashType`, `publicKey` and `signatureAlgorithm` properties.

```ts
// before
const hashType = signatureTemplate.getHashType();
const publicKey = signatureTemplate.getPublicKey();
const signatureAlgorithm = signatureTemplate.getSignatureAlgorithm();

// after
const sighashType = signatureTemplate.sighashType;
const publicKey = signatureTemplate.publicKey;
const signatureAlgorithm = signatureTemplate.signatureAlgorithm;
```

Note that `getHashType()` returned the sighash type with the BCH fork ID flag applied, while the `sighashType` property returns the configured sighash type as it was passed to the constructor.

The `bchForkId` parameter has been removed from `generateSignature()`. A signature without the BCH fork ID flag is invalid under BCH consensus rules, so the flag is now always applied when signing.

```ts
// before
const signature = signatureTemplate.generateSignature(sighash, bchForkId);

// after
const signature = signatureTemplate.generateSignature(sighash);
```

The `HashType` enum has been renamed to `SighashType`.

```ts
// before
const signatureTemplate = new SignatureTemplate(wif, HashType.SIGHASH_ALL | HashType.SIGHASH_UTXOS);

// after
const signatureTemplate = new SignatureTemplate(wif, SighashType.SIGHASH_ALL | SighashType.SIGHASH_UTXOS);
```

#### UTXOs must include their locking bytecode

UTXOs returned by network providers now include a `lockingBytecode` field with the actual locking bytecode of the UTXO, and input UTXOs passed to the `TransactionBuilder` are required to include this field.

If you fetch UTXOs from a standard network provider, no code changes are needed. If you construct UTXOs manually (e.g. from your own indexer or persisted data) or implement a custom network provider, you need to add the `lockingBytecode` field:

```ts
// before
const utxo = { txid, vout, satoshis };

// after
const utxo = { txid, vout, satoshis, lockingBytecode };
```

Since the spent UTXO's `lockingBytecode` is now the source of truth for the locking script, the `generateLockingBytecode()` method was removed from the `Unlocker` interface. If you implement custom unlockers, remove the `generateLockingBytecode()` method from your implementation.

#### MockNetworkProvider transaction validation

The `MockNetworkProvider` now validates sent transactions against the BCH VM by default, so tests that send invalid transactions (e.g. with placeholder signatures, or with a locktime above the mock block height) now fail. The spent UTXOs also need to exist in the mock UTXO set, even when `updateUtxoSet` is `false`. If you want to keep the old behaviour, set `validateTransactions` to `false`:

```ts
const provider = new MockNetworkProvider({ validateTransactions: false });
```

## v0.12 to v0.13

### cashc compiler

#### bounded bytes casting

To indicate that `bytes4(bytes)` casting is purely semantic (and does not offer any type safety), we have renamed it to `unsafe_bytes4(bytes)`. We have also disallowed `bytes4(int)` casting (see section *int to padded bytes casting*).

```solidity
bytes x = 0x12345678;

// before
bytes4(x); // => 0x12345678 (correct semantic cast)
bytes5(x); // => 0x12345678 (incorrect semantic cast)

// after
// marked as unsafe to indicate that this is a purely semantic cast
unsafe_bytes4(x); // => 0x12345678 (correct semantic cast)
unsafe_bytes5(x); // => 0x12345678 (incorrect semantic cast)
```

#### int to padded bytes casting

In the past, `bytes4(int)` or `bytes(int, 4)` would perform a `NUM2BIN` operation, padding the value to 4 bytes, while `bytes4(bytes)` was a purely semantic type cast. This caused confusion, so instead you can now use the `toPaddedBytes(int, length)` function to perform the same padding (`NUM2BIN`) operation.

```solidity
// before
bytes4(5); // => 0x05000000
bytes(5, 4); // => 0x05000000

// after
toPaddedBytes(5, 4); // => 0x05000000
```

#### bool casting

The `bool()` casting function now correctly changes the value of the argument to `true` for non-zero values and `false` for zero values, instead of only semantically treating the value as a boolean. This worked correctly when using the boolean directly inside `require` or `if` statements, but not when using it in a comparison.

```solidity
// before
require(bool(5)); // => true
require(bool(5) == true); // => false || compiles to 0x05 0x01 OP_NUMEQUALVERIFY

// after
require(bool(5)); // => still true
require(bool(5) == true); // => true || compiles to 0x05 OP_0NOTEQUAL 0x01 OP_NUMEQUALVERIFY
```

If you want to keep the old behaviour (without added opcodes), you can use the `unsafe_bool()` casting function instead.

#### Function parameter type enforcement

Function parameter types are now strictly enforced by default. Previously, no length checks were performed on bounded bytes types like `bytes20` and `bytes32` and no value checks were performed on boolean values. That meant that you could pass arguments to functions that were not of the correct type, which could lead to runtime vulnerabilities.

We made this the new compiler default because it is more secure and more explicit. If you want to opt out of this behaviour, you can set the `enforceFunctionParameterTypes` option to `false` in the compiler options when compiling programmatically, or use the `--skip-enforce-function-parameter-types` flag when using the CLI.

Now, the compiler adds extra opcodes to the script to enforce the correct types. If you pass a byte string of an incorrect length to a function that expects e.g. a `bytes20`, the transaction will fail. If you pass in a numeric non-boolean value to a function that expects a `bool`, it will be converted to a boolean value using the `OP_0NOTEQUAL` opcode. If you pass in a non-numeric value to a function that expects a `bool`, the transaction will fail.

We added no extra checks for `int` values, because any numeric operations on a non-numeric value will automatically fail the entire transaction.

#### Locktime guard enforcement

The `enforceLocktimeGuard` option has been added to the compiler options. This option controls whether the compiler should inject a `require(tx.time >= tx.locktime)` check when `tx.locktime` is used without a `require(tx.time >= ...)` check in scope. By default, this is enabled. If you want to opt out of this behaviour, you can set the `enforceLocktimeGuard` option to `false` in the compiler options when compiling programmatically, or use the `--skip-enforce-locktime-guard` flag when using the CLI.

### CashScript SDK

The `addressType` option on the `Contract` constructor has been renamed to `contractType`.

```ts
// Before: addressType option
const contract = new Contract(artifact, constructorArgs, { addressType: 'p2sh32' });

// After: contractType option
const contract = new Contract(artifact, constructorArgs, { contractType: 'p2sh32' });
```

### Network Provider

If you are using a custom network provider, you will need to update the code for the custom provider to implement the new `getUtxosForLockingBytecode()` method to be compatible with the new `NetworkProvider` interface.

```ts
  /**
   * Retrieve all UTXOs (confirmed and unconfirmed) for a given locking bytecode.
   * @param lockingBytecode The locking bytecode for which we wish to retrieve UTXOs.
   * @returns List of UTXOs spendable by the provided locking bytecode.
   */
  getUtxosForLockingBytecode(lockingBytecode: Uint8Array | string): Promise<Utxo[]>;
```

### FullStackNetworkProvider & BitcoinRpcNetworkProvider

The `FullStackNetworkProvider` and `BitcoinRpcNetworkProvider` have been removed from the SDK. If you were using these providers, you will need to update your code to use a different network provider.

```ts
// Before: FullStackNetworkProvider
const provider = new FullStackNetworkProvider('mainnet', bchjs);

// After: ElectrumNetworkProvider
const provider = new ElectrumNetworkProvider('mainnet');
```

## v0.11 to v0.12

There are several breaking changes to the SDK in this release.

### CashScript SDK

#### Old Transaction Builder Removal

The most impactful breaking change is the removal of the deprecated 'Simple Transaction Builder'. See [below for steps to migrate to the new transaction builder](/docs/releases/migration-notes#sdk-transaction-builder).

#### Contract constructor
Before, the `provider` option was optional in the `Contract` constructor. This is no longer the case.

```ts
// Before: defaults to mainnet ElectrumNetworkProvider
const contract = new Contract(artifact, constructorArgs);

// After: explicitly specify the provider
const provider = new ElectrumNetworkProvider('mainnet');
const contract = new Contract(artifact, constructorArgs, { provider });
```

#### Transaction Builder
Before, the `setMaxFee()` method was used to set the maximum fee for the transaction. This was replaced with the `maximumFeeSatoshis` option in the constructor. Additionally, the `maximumFeeSatsPerByte` option was added.

```ts
// Before: setMaxFee() was used to set the maximum fee
const builder = new TransactionBuilder({ provider }).setMaxFee(1000n);

// After: maximumFeeSatoshis option was added to the constructor
const builder = new TransactionBuilder({ provider, maximumFeeSatoshis: 1000n });
```

Additionally, `transactionBuilder.bitauthUri()` was renamed to `transactionBuilder.getBitauthUri()` for consistency.

#### MockNetworkProvider

Before, the `updateUtxoSet` option was `false` by default for the `MockNetworkProvider`. This is now `true` by default to better match real-world network behaviour.

```ts
// Before: updateUtxoSet is false by default
const provider = new MockNetworkProvider();

// After: updateUtxoSet is true by default, if you want to keep the old behaviour, set it to false
const provider = new MockNetworkProvider({ updateUtxoSet: false });
```

Earlier, the `MockNetworkProvider` also automatically added some test UTXOs to the provider, which is no longer the case. Make sure to add any UTXOs you need manually.

## v0.10 to v0.11

There are several breaking changes to the compiler and SDK in this release. They are listed below in their own sections.

### cashc compiler

`tx.age` was renamed to `this.age` to better reflect that it enforces a UTXO-level locktime check (*not* transaction-level). To migrate, replace all occurrences of `tx.age` with `this.age`.

### SDK: Transaction Builder

The 'Simple Transaction builder' has been marked as deprecated and the 'Advanced Transaction Builder' is now simply referred to as the CashScript `Transaction Builder`, as there is only one supported for the future.

#### Example
Since the new transaction builder is quite different from the old one, it may be useful to see an example refactored from the old way to the new way.

With the deprecated 'simple transaction builder' the API looked like this:

```js
import { ElectrumNetworkProvider, SignatureTemplate } from 'cashscript';

const provider = new ElectrumNetworkProvider(Network.MAINNET);

// Optionally specify the contract UTXO
const contractUtxos = await contract.getUtxos();
const selectedContractUtxo = contractUtxos[0]

// Specify Bob Utxo to add to the transaction
const bobUtxos = await provider.getUtxos(bobAddress);
const selectedUtxoBob = bobUtxos[0]

const bobSignatureTemplate = new SignatureTemplate(bobPriv)

// Start building the transaction
const txDetails = await contract.functions
  .transfer(bobSignatureTemplate)
  .from(selectedContractUtxo)
  .fromP2PKH(selectedUtxoBob, bobSignatureTemplate)
  .to('bitcoincash:qrhea03074073ff3zv9whh0nggxc7k03ssh8jv9mkx', 10000n)
  .withoutChange()
  .send();
```

With the new transaction builder the API looks like this:


```js
import { TransactionBuilder, ElectrumNetworkProvider, SignatureTemplate } from 'cashscript';

const provider = new ElectrumNetworkProvider(Network.MAINNET);

// Specify the contract UTXO
const contractUtxos = await contract.getUtxos();
const selectedContractUtxo = contractUtxos[0]

// Specify Bob Utxo to add to the transaction
const bobUtxos = await provider.getUtxos(bobAddress);
const selectedUtxoBob = bobUtxos[0]

const bobSignatureTemplate = new SignatureTemplate(bobPriv)

// Start building the transaction
const txDetails = await new TransactionBuilder({ provider })
  .addInput(selectedContractUtxo, contract.unlock.transfer(bobSignatureTemplate))
  .addInput(selectedUtxoBob, bobSignatureTemplate.unlockP2PKH())
  .addOutput({
    to: 'bitcoincash:qrhea03074073ff3zv9whh0nggxc7k03ssh8jv9mkx',
    amount: 10000n
  })
  .send();
```

With the new transaction builder, all inputs and outputs are explicitly specified. This means that there are no automatic change outputs added (for BCH or tokens). This means that there are also no `.withMinChange()`, `.withoutChange()`, `.withoutTokenChange()`, `withHardcodedFee()`, or `.withFeePerByte()` methods. The developer is responsible for manually adding change outputs. There is still an option to use `.setMaxFee()` as a security measure to prevent the transaction from being too expensive.

### SDK: ElectrumNetworkProvider

The underlying `electrum-cash` library has been migrated to the new `@electrum-cash/network` package. This drops support for electrum cluster functionality. We reworked the second parameter of the `ElectrumNetworkProvider` constructor to be an options object, which can contain a custom electrum client or a custom hostname.

If you were not using custom clusters, there is no need to change anything. If you were using custom clusters, you will need to update your code to use the new `@electrum-cash/network` package and use a single client instead of a cluster.

#### Example

Before:

```ts
import { ElectrumCluster, ClusterOrder } from 'electrum-cash';
import { ElectrumNetworkProvider } from 'cashscript';

const customCluster = new ElectrumCluster('CashScript Application', '1.4.1', 2, 3, ClusterOrder.PRIORITY);
customCluster.addServer('bch.imaginary.cash', 50004, ElectrumTransport.WSS.Scheme, false);
customCluster.addServer('blackie.c3-soft.com', 50004, ElectrumTransport.WSS.Scheme, false);
customCluster.addServer('electroncash.dk', 50004, ElectrumTransport.WSS.Scheme, false);

const provider = new ElectrumNetworkProvider('mainnet', customCluster);
```

After:

```ts
import { ElectrumClient } from '@electrum-cash/network';
import { ElectrumNetworkProvider } from 'cashscript';

const customClient = new ElectrumClient('CashScript Application', '1.4.1', 'bch.imaginary.cash');
const provider = new ElectrumNetworkProvider('mainnet', { electrum: customClient });

// or

const provider = new ElectrumNetworkProvider('mainnet', { hostname: 'bch.imaginary.cash' });
```

## v0.9 to v0.10

### CashScript SDK

The `Reason` enum + `FailedTimeCheckError` and `FailedSigCheckError` errors have been removed. If you were using these to check your transaction errors, you should now use the new error classes `FailedRequireError`, `FailedTransactionEvaluationError` and `FailedTransactionError`.

If you were using `transaction.meep()` or using the `meep` string in errors, you should now use `transaction.bitauthUri()` to get a BitAuth URI for debugging or use the `bitauthUri` string in errors.

The `Argument` type has been split into `FunctionArgument` and `ConstructorArgument` and the `encodeArgument` function has been renamed to `encodeFunctionArgument`. If you were using these types in your code, you should update your code to use the new types, depending on whether you were using them as function arguments or constructor arguments.

## v0.7 to v0.8

### cashc compiler
`cashc` is now a [Pure ESM package](https://gist.github.com/sindresorhus/a39789f98801d908bbc7ff3ecc99d99c). This means that you can no longer use `require` to import `cashscript`. For more information, see the [ESM documentation](https://nodejs.org/api/esm.html).

`LockingBytecodeP2SH` should be replaced with `LockingBytecodeP2SH20` to keep the same behaviour, or updated to `LockingBytecodeP2SH32` to use the recommended new `P2SH32` Address type.

### CashScript SDK
`cashscript` is now a [Pure ESM package](https://gist.github.com/sindresorhus/a39789f98801d908bbc7ff3ecc99d99c). This means that you can no longer use `require` to import `cashscript`. For more information, see the [ESM documentation](https://nodejs.org/api/esm.html).

#### Contract instantiation
When instantiating a `Contract` object, you now have to pass an options object as a third parameter instead of a network provider. This options object contains the network provider, as well as the address type. The address type defaults to `p2sh32` but can be changed to `p2sh20` if you want to keep the same address type as in earlier versions of the SDK.
```ts
// old
const contract = new Contract(artifact, constructorArgs, provider);

// new
const options = { provider, addressType: 'p2sh20' };
const contract = new Contract(artifact, constructorArgs, options);
```

#### SIGHASH_UTXO
All signature templates use `SIGHASH_ALL | SIGHASH_UTXOS` now, to keep using only the previous `SIGHASH_ALL`, overwrite it in the following way:
```ts
const sig = new SignatureTemplate(wif, HashType.SIGHASH_ALL);
```
Note that you *need* to use only `SIGHASH_ALL` if you're still using "old-style" covenants (from CashScript v0.6.0 and lower). It is recommended to upgrade to the new "native" covenants (from CashScript v0.7.0 and higher) instead.

#### bigint
You can no longer use `number` inputs for constructor arguments, function arguments, or input/output amounts. Use `bigint` instead. `contract.getBalance()` and `contract.getUtxos()` now also return `bigint` for satoshi amounts instead of `number`.

#### Name changes & removal of deprecated features
- Network options `"testnet"` and `"staging"` should be replaced with `"testnet3"` and `"testnet4"` respectively.
- `contract.getRedeemScriptHex()` should be replaced with `contract.bytecode`.
- `BitboxNetworkProvider` has been removed since Bitbox is long deprecated. Switch to modern solutions like `ElectrumNetworkProvider` instead.

## v0.6 to v0.7
### cashc compiler
The older *preimage-based* introspection/covenants have been replaced with the newly supported *native* introspection/covenants. This has significant consequences for any existing covenant contracts, but in general this native introspection makes covenants more accessible, flexible and efficient. See below for a list of changes. In some cases there is no one to one mapping between the old introspection and the new introspection methods, so the logic of the smart contracts will need to be refactored as well.

Most importantly, it is now possible to access specific data for all individual inputs and outputs, rather than e.g. working with hashes of the outputs (`tx.hashOutputs`). This offers more flexibility around the data you want to enforce. For more information about this new *native* introspection functionality, refer to the [Global covenant variables](/docs/language/globals#introspection-variables) section of the documentation, the [Covenants guide](/docs/design/covenants) and the [Native Introspection CHIP](https://gitlab.com/GeneralProtocols/research/chips/-/blob/master/CHIP-2021-02-Add-Native-Introspection-Opcodes.md).

#### Covenant variables
- `tx.version` and `tx.locktime` used to be `bytes4`, but are now `int`.
- `tx.hashtype` has been removed and can no longer be accessed.
- `tx.hashPrevouts` and `tx.outpoint` have been removed. Instead, the outpoints of individual inputs can be accessed with `tx.inputs[i].outpointTransactionHash` and `tx.inputs[i].outpointIndex`. The index of the *active* input can be accessed with `this.activeInputIndex`.
- `tx.hashSequence` and `tx.sequence` have been removed. Instead, the sequence numbers of individual inputs can be accessed with `tx.inputs[i].sequenceNumber`. The index of the *active* input can be accessed with `this.activeInputIndex`.
- `tx.bytecode` has been renamed to `this.activeBytecode`
- `tx.value` has been removed. Instead, the value of individual inputs can be accessed with `tx.inputs[i].value`. The index of the *active* input can be accessed with `this.activeInputIndex`.
- `tx.hashOutputs` has been removed. Instead, the value and locking bytecode of individual outputs can be accessed separately with `tx.outputs[i].value` and `tx.outputs[i].lockingBytecode`.

Additionally, it is now possible to access the *number* of inputs and outputs with `tx.inputs.length` and `tx.outputs.length`. It is also possible to access individual inputs' locking bytecode and unlocking bytecode with `tx.inputs[i].lockingBytecode` and `tx.inputs[i].unlockingBytecode`. It is also no longer a requirement to have a signature check somewhere in the contract in order to use this introspection/covenant functionality.

#### Utility classes
`OutputP2PKH`, `OutputP2SH` and `OutputNullData` have been replaced by `LockingBytecodeP2PKH`, `LockingBytecodeP2SH` and `LockingBytecodeNullData` respectively. These new classes *only* produce the locking bytecode, rather than the full output (including value). This means that the locking bytecode and value of outputs need to be checked separately.

#### Other changes
Casting from `sig` to `datasig` has been removed since that was only useful for old-style covenants. If, for any reason, you do want to cast a sig to a datasig you will need to manually cut the `hashtype` off the end and update `datasig(s)` to `s.split(s.length - 1)[0]`.

#### Example
Since the new covenant functionality is very different from the existing, it may be useful to see a complex covenant contract refactored from the old way to the new way.

```solidity title="Mecenas.cash v0.6.0"
pragma cashscript ^0.6.0;

contract Mecenas(bytes20 recipient, bytes20 funder, int pledge, int period) {
    function receive(pubkey pk, sig s) {
        require(checkSig(s, pk));
        require(tx.age >= period);

        int minerFee = 1000;
        int intValue = int(bytes(tx.value));

        if (intValue <= pledge + minerFee) {
            // The contract has less value than the pledge, or equal.
            // The recipient must claim all of it.

            bytes8 amount1 = bytes8(intValue - minerFee);
            bytes34 out1 = new OutputP2PKH(amount1, recipient);
            require(hash256(out1) == tx.hashOutputs);
        } else {
            // The contract has more value than the pledge. The recipient must
            // also add one change output sending the remaining coins back
            // to the contract.

            bytes8 amount1 = bytes8(pledge);
            bytes8 amount2 = bytes8(intValue - pledge - minerFee);
            bytes34 out1 = new OutputP2PKH(amount1, recipient);
            bytes32 out2 = new OutputP2SH(amount2, hash160(tx.bytecode));
            require(hash256(out1 + out2) == tx.hashOutputs);
        }
    }

    function reclaim(pubkey pk, sig s) {
        require(hash160(pk) == funder);
        require(checkSig(s, pk));
    }
}
```

```solidity title="Mecenas.cash 0.7.0"
contract Mecenas(bytes20 recipient, bytes20 funder, int pledge, int period) {
    function receive() {
        require(tx.age >= period);

        // Check that the first output sends to the recipient
        bytes25 recipientLockingBytecode = new LockingBytecodeP2PKH(recipient);
        require(tx.outputs[0].lockingBytecode == recipientLockingBytecode);

        // Calculate the value that's left
        int minerFee = 1000;
        int currentValue = tx.inputs[this.activeInputIndex].value;
        int changeValue = currentValue - pledge - minerFee;

        // If there is not enough left for *another* pledge after this one,
        // we send the remainder to the recipient. Otherwise we send the
        // remainder to the recipient and the change back to the contract
        if (changeValue <= pledge + minerFee) {
            require(tx.outputs[0].value == currentValue - minerFee);
        } else {
            require(tx.outputs[0].value == pledge);
            bytes changeBytecode = tx.inputs[this.activeInputIndex].lockingBytecode;
            require(tx.outputs[1].lockingBytecode == changeBytecode);
            require(tx.outputs[1].value == changeValue);
        }
    }

    function reclaim(pubkey pk, sig s) {
        require(hash160(pk) == funder);
        require(checkSig(s, pk));
    }
}
```

## v0.5 to v0.6
### cashc compiler
The exports for library usage of `cashc` have been updated. All utility-type exports have been moved to the `@cashscript/utils` package, but they are still accessible from the `utils` export from `cashc`. Note that the recommended use of `cashc` is still the CLI, not the NPM package.

In v0.5 you could encode a string like this:
```js
const { Data } = require('cashc');

const encodedString = Data.encodeString('Hello World');
```

While for v0.6 you'd need to use the `utils` export or `@cashscript/utils`:
```js
const { utils } = require('cashc');
const { encodeString } = require('@cashscript/utils');

const encodedString = utils.encodeString('Hello World');
const encodedString = encodeString('Hello World');
```

---

Compilation functions used to be exported as part of the `CashCompiler` object, but are now exported as standalone functions.

In v0.5 compilation looked like this:
```js
const { CashCompiler } = require('cashc');

const Mecenas = CashCompiler.compileFile(path.join(__dirname, 'mecenas.cash'));
```

In v0.6, this needs to be changed to this:
```js
const { compileFile } = require('cashc');

const Mecenas = compileFile(path.join(__dirname, 'mecenas.cash'));
```

### CashScript SDK
The CashScript SDK no longer depends on `cashc` and no longer exports the `CashCompiler` object. This reflects the recommended usage where the CLI is used for compilation and the artifact JSON is saved. Then this artifact JSON can be imported into the CashScript SDK. If you prefer to compile your contracts from code, you need to add `cashc` as a dependency and use its compilation functionality.

## v0.4 to v0.5
### CashScript SDK
The contract instantiation flow has been refactored to enable compatibility with more BCH libraries and simplify the different classes involved.

---

In v0.4 a contract could be compiled or imported using `Contract.compile()` or `Contract.import()`, which returned a Contract object. On that Contract object `contract.new(...args)` could be called, which returned an Instance object. In the v0.5 release, the Contract and Instance objects have been merged and simplified, while the compilation has been extracted into its own class.

In v0.4, contract instantiation looked like this:
```js
const { Contract } = require('cashscript');

const Mecenas = Contract.compile(path.join(__dirname, 'mecenas.cash'), 'testnet');
const contract = Mecenas.new(alicePkh, bobPkh, 10000);
```

In v0.5, this needs to be changed to look like this:
```js
const { CashCompiler, ElectrumNetworkProvider, Contract } = require('cashscript');

const Mecenas = CashCompiler.compileFile(path.join(__dirname, 'mecenas.cash'));
const provider = new ElectrumNetworkProvider('testnet');
const contract = new Contract(Mecenas, [alicePkh, bobPkh, 10000], provider);
```

---

* Transaction object's `.send()` function now returns either a libauth Transaction or raw hex string rather than a BITBOX Transaction. If it is necessary, the raw hex string can be imported into libraries such as BITBOX to achieve similar functionality as before.

* In v0.4.1, `Sig` was deprecated in favour of `SignatureTemplate`. In v0.5.0, the deprecated class has been removed. All occurrences of `Sig` should be replaced with `SignatureTemplate`.

See the [release notes](/docs/releases/release-notes#v050) for an overview of other new changes.

## v0.3 to v0.4
### cashc compiler
In v0.3, casting an `int` type to a `bytes` would perform an `NUM2BIN` operation, padding the value to 8 bytes. This made `bytes(10)` equivalent to `bytes8(10)`. From v0.4.0 onwards, casting to an *unbounded* `bytes` type is only a semantic cast, indicating that the `int` value should be treated as a `bytes` value.

* If you need the old behaviour, you should change all occurrences of `bytes(x)` to `bytes8(x)`.

### CashScript SDK
The entire `Transaction` flow has been refactored to a more fluent chained TransactionBuilder API.

* All occurrences of `.send(to, amount)` should be replaced with `.to(to, amount).send()`.
* All occurrences of `.send(outputs)` should be replaced with `.to(outputs).send()`.
  * Alternatively, the list of `outputs` can be split up between several `.to()` calls.
  * If any of the outputs contain `opReturn` outputs, these should be added separately using `.withOpReturn(chunks)`
* The same transformations are applicable to all `.meep()` calls.
* The `meep()` function previously logged the meep command automatically, but now it returns the command as a string, so you should `console.log()` the command separately.
* All transaction options previously included in the `TxOptions` object should now be provided using chained functions.
  * The `time` option should be provided using the `.withTime(time)` function.
  * The `age` option should be provided using the `.withAge(age)` function.
  * The `fee` option should be provided using the `.withHardcodedFee(fee)` function.
  * The `minChange` option should be provided using the `.withMinChange(minChange)` function.

In v0.2.2, `Contract.fromCashFile()` and `Contract.fromArtifact()` were deprecated in favour of `Contract.compile()` and `Contract.import()`. In v0.4.0, the deprecated functions have been removed.

* All occurrences of `Contract.fromCashFile()` should be replaced with `Contract.compile()`.
* All occurrences of `Contract.fromArtifact()` should be replaced with `Contract.import()`.

See the [release notes](/docs/releases/release-notes#v040) for an overview of other new changes.
