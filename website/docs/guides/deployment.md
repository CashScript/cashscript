---
title: Contract Deployment
sidebar_label: Contract Deployment
---

Not every CashScript contract needs a deployment transaction. For stateless contracts like multisig wallets, vaults, and escrows, you simply compile the contract, share its address, and send funds to it.

Deployment is only needed for **stateful contract systems** where CashTokens authenticate contract state. In these systems, a genesis transaction creates one or more token categories and initializes the contract UTXOs with their initial token amounts, NFT capabilities, and NFT commitments.

## Preparing a Deployment

### Contract Addresses

CashScript contract addresses are deterministic — derived from the compiled artifact, the constructor arguments, the contract type (`p2sh32` by default) and the network. Anyone with these can reconstruct the exact address offline, which is what makes [deployment verification](#verifying-a-deployment) possible.

```ts
import { Contract } from 'cashscript';
import artifact from './my_contract.artifact.js';

const contract = new Contract(artifact, [oraclePublicKey, startBlockHeight], { provider });

console.log(contract.address);
console.log(contract.tokenAddress); // CashToken-aware address
```

### Constructor Arguments

Some constructor arguments need to be prepared before deployment:

- **Token IDs from other categories**: multi-contract systems often pass token category IDs as constructor arguments (with byte order swapped).
- **Locking bytecodes from other contracts**: instantiate the referenced contract first, then pass its `lockingBytecode` to the dependent contract.
- **Public keys**: derive any oracle or authority keys ahead of time.

```ts
import { swapEndianness } from '@bitauth/libauth';
import { Contract } from 'cashscript';

// Swap endianness of standard tokenIds before passing them into a contract
const contractA = new Contract(artifactA, [swapEndianness(tokenIdX), swapEndianness(tokenIdY)], { provider });

// Pass contractA's locking bytecode to a dependent contract
const contractB = new Contract(artifactB, [contractA.lockingBytecode, oraclePublicKey, startBlockHeight], { provider });
```

:::caution
Double-check all constructor arguments before deploying. Values like fee addresses or authority keys are often permanent once live.
:::

### Token IDs and vout0 UTXOs

On Bitcoin Cash, spending a `vout: 0` UTXO can create a new token category whose ID equals that UTXO's `txid`. Prepare one `vout: 0` UTXO per token category up front so every token ID is known before instantiating contracts that reference them. Independent genesis transactions can then be broadcast in parallel.

### Setup Wallet

Use a funded setup wallet to create the `vout: 0` UTXOs and broadcast the genesis transaction. Each contract output also needs enough BCH for dust, commonly 1000 sats.

The setup wallet may already have suitable `vout: 0` UTXOs. If not, send BCH from the setup wallet back to itself as the only output of a transaction. Since it is the only output, it will be at index `0`.

```ts
import { TransactionBuilder, SignatureTemplate, ElectrumNetworkProvider } from 'cashscript';
import type { Utxo } from 'cashscript';

// Create a vout0 UTXO by sending BCH to yourself.
async function createVout0(
  provider: ElectrumNetworkProvider,
  address: string,
  utxos: Utxo[],
  template: SignatureTemplate,
): Promise<Utxo> {
  const selectedUtxo = utxos.find(utxo => utxo.vout !== 0 && !utxo.token);
  if (!selectedUtxo) throw new Error('No eligible UTXO available');

  const amount = selectedUtxo.satoshis - 500n;
  const txBuilder = new TransactionBuilder({ provider });
  txBuilder.addInput(selectedUtxo, template.unlockP2PKH());
  txBuilder.addOutput({ to: address, amount });

  const txDetails = await txBuilder.send();
  return { satoshis: amount, txid: txDetails.txid, vout: 0 };
}
```

:::tip
Test the full deployment flow on chipnet before mainnet. This validates your transaction structure, constructor arguments, and state encoding before anything has permanent value.
:::

## Genesis Transaction

The genesis transaction creates the CashToken category and sends the initial token outputs to the relevant contract addresses. It can include:

- **Fungible tokens**: the initial token supply.
- **Minting NFTs**: authority for contracts that need to create new NFTs later.
- **Mutable NFTs**: updatable contract state stored in NFT commitments.
- **Immutable NFTs**: fixed identifying data.

:::info
When fungible token supply will be locked inside covenants, it is common to mint the maximum possible amount (`9223372036854775807`). This is only safe when the covenants strictly enforce the actual circulating supply.
:::

```ts
import { TransactionBuilder, SignatureTemplate } from 'cashscript';

const template = new SignatureTemplate(privateKey);
const tokenId = genesisUtxo.txid;

const txBuilder = new TransactionBuilder({ provider });
txBuilder.addInput(genesisUtxo, template.unlockP2PKH());
txBuilder.addOutput({
  to: contractA.tokenAddress,
  amount: 1000n,
  token: { category: tokenId, amount: 9223372036854775807n },
});
txBuilder.addOutput({
  to: contractB.tokenAddress,
  amount: 1000n,
  token: {
    category: tokenId,
    amount: 0n,
    nft: { capability: 'minting', commitment: initialStateHex },
  },
});
// Add more outputs as needed.
txBuilder.addBchChangeOutputIfNeeded({ to: changeAddress, feeRate: 1.0 });

const txDetails = await txBuilder.send();
```

### Initial State

NFT commitments are commonly used to encode the initial state of a contract at deployment. For example, a contract might store a starting counter, block height, or configuration value in the NFT commitment.

Use the same encoding that your contract expects. For VM number values, use `@cashscript/utils` and `@bitauth/libauth` helpers to avoid mismatches.

```ts
import { binToHex } from '@bitauth/libauth';
import { encodeIntAsFixedBytes } from '@cashscript/utils';

// Encode initial state as 4-byte counter + 4-byte block height.
function encodeInitialState(counter: bigint, blockHeight: bigint): string {
  const encodedCounter = encodeIntAsFixedBytes(counter, 4);
  const encodedBlockHeight = encodeIntAsFixedBytes(blockHeight, 4);
  return binToHex(encodedCounter) + binToHex(encodedBlockHeight);
}
```

### Duplicate Contract UTXOs

For systems expecting [concurrent usage](/docs/design/concurrency), create multiple identical contract UTXOs in the genesis transaction. Each duplicate sits at the same contract address with the same token type, allowing independent transactions to spend different UTXOs without conflicting.

When duplicating UTXOs that hold fungible tokens, distribute the total supply exactly across them:

```ts
const supplyPerUtxo = MAX_TOKEN_SUPPLY / BigInt(numberOfDuplicates);
const remainder = MAX_TOKEN_SUPPLY % BigInt(numberOfDuplicates);
const supplyLastUtxo = supplyPerUtxo + remainder;
```

### BCMR Metadata

The [Bitcoin Cash Metadata Registry (BCMR)][bcmr] associates metadata (name, ticker, decimals, icon) with CashToken categories via an authchain. Include a dust output at index `0` to a designated authchain address in the genesis transaction:

```ts
// Dust output at vout 0 to anchor the BCMR authchain
txBuilder.addOutput({ to: bcmrAuthchainAddress, amount: 1000n });
```

You can publish the metadata `OP_RETURN` (protocol identifier, registry hash, and URL) directly in the genesis transaction — by preparing the `vout: 0` UTXO first so you know the token ID before publishing the registry — or in a follow-up authchain transaction. See the [CashTokens guide](/docs/design/cashtokens#cashtokens-bcmr-metadata) for tooling.

## After Deployment

Once the genesis transaction is broadcast:

- **Save the deployment configuration**: persist token IDs, constructor arguments, network, and artifact version.
- **Verify BCMR indexing**: check that a BCMR indexer resolves your token metadata.
- **Verify the deployment**: run a standalone verification script against the live genesis transaction.
- **Set up infrastructure**: see the [infrastructure guide](/docs/guides/infrastructure) for storing contract details and running transaction servers.

## Deployment Configuration

Store deployment parameters in a typed configuration object as the single source of truth for your app, tests, and verification scripts:

```ts
interface MyDeployment {
  name: string;
  network: 'mainnet' | 'chipnet';
  contractVersion: string;
  tokenIds: {
    myTokenId: string;
  };
  contractParams: {
    oraclePublicKey: string;
    startBlockHeight: bigint;
    // Add other params here.
  };
}
```

:::tip
Keeping named deployment configs (e.g. `mainnet`, `chipnet`, `staging`) side by side makes it easy to swap parameters like test oracles before deploying to mainnet.
:::

## Verifying a Deployment

A contract system is only trustless if anyone can independently verify what was deployed on-chain. Reconstruct every expected contract address from the published artifacts and deployment configuration, then inspect every output of the genesis transaction.

:::caution
Keep verification scripts separate from deployment scripts so anyone with the artifacts and deployment config can run them independently.
:::

### What to Verify

Inspect **every** output of the genesis transaction — any token sent to an unexpected address (such as a regular P2PKH address) could retain unauthorized control over the token category:

1. **Token outputs**: every token output goes to an expected contract or authchain address.
2. **Token category**: each token output matches the expected token ID.
3. **NFT capability**: each NFT has the expected capability (`minting`, `mutable`, or `none`).
4. **NFT commitment**: commitments match the expected initial state.
5. **Fungible token amount**: total supply is distributed as expected.
6. **Genesis input**: the first input's previous txid matches the token ID.

```ts
const expectedAddresses = new Set([
  contractA.tokenAddress,
  contractB.tokenAddress,
  // Add all expected contract addresses.
]);

for (const output of genesisTxOutputs) {
  if (output.tokenData && !expectedAddresses.has(output.address)) {
    throw new Error(`Unexpected token output to address: ${output.address}`);
  }

  // Validate capability, commitment, and amount for each known address.
}
```

[bcmr]: https://cashtokens.org/docs/bcmr/chip/
