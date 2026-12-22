---
title: Modular Contract Design
sidebar_label: Modular Contract Design
---

A single CashScript contract can only grow so far: its bytecode is capped at [10,000 bytes](/docs/compiler/script-limits#maximum-contract-size-p2sh), every transaction pays for every function in the contract, and a single UTXO can only be spent by one transaction at a time. **Modular contract design** splits larger systems into smaller contracts in separate UTXOs that are combined in a single transaction when needed.

CashTokens make this possible: each contract UTXO carries an NFT that authenticates it to other contracts in the transaction, and its NFT commitment stores state. Production systems like [ParyonUSD][paryon], [Moria][moria] and [BCH Pump][bchpump] follow this pattern, building on concepts from [Jedex][jedex].

:::tip
This page builds on [Covenants & Introspection](/docs/design/covenants) and [CashTokens](/docs/design/cashtokens). Read those first if NFT capabilities, commitments or local state are new to you.
:::

## Why Split a Contract System

- **Transaction size and cost.** Transactions only include the bytecode of the contracts they actually spend, and each input gets its own [op-cost](/docs/compiler/script-limits#operation-cost-limit) budget.
- **Readability and auditability.** Single-purpose contracts are easier to write, review and test than one large contract with many functions.
- **Concurrency.** Users only contend on UTXOs with shared state; stateless contracts can be duplicated freely (see [Contract Concurrency](/docs/design/concurrency)).
- **Composability.** Representing authority as tokens lets any contract (e.g. a multisig or timelock) hold that authority without changing the contracts that check it.

Modularity adds overhead: each extra contract requires its own input, output, dust amount, and continuation checks, plus more client-side transaction building. Start by deduplicating code with [user-defined functions and global constants](/docs/design/optimization#sharing-code-with-functions-and-constants), and only split a contract when size, cost, or contention requires it.

## Contracts as Transaction Inputs

Bitcoin Cash validates every input independently, while [introspection](/docs/language/globals#introspection-variables) lets each input inspect the whole transaction. In a modular transaction, multiple contract UTXOs are spent together and each enforces two things:

1. **Authentication** of its neighbours: verifying the other inputs are genuine contracts in the system.
2. **Continuation** of itself: checking that it is recreated properly in the outputs if it should persist (or delegating state/balance updates to a trusted function contract).

### Authenticating by Locking Bytecode or by Token

Passing another contract's `lockingBytecode` as a constructor argument (see [deployment guide](/docs/guides/deployment#constructor-arguments)) proves an input runs specific code, but has two limitations:

- Anyone can fund a contract address, so matching locking bytecode doesn't prove an input is the *real* deployed instance.
- Two contracts cannot embed each other's locking bytecode without creating a circular dependency.

Token categories solve both. Because a category is created once at [genesis](/docs/guides/deployment#token-ids-and-vout0-utxos) and new NFTs require a minting capability, **an NFT of the system's category with the expected capability and commitment proves membership**. Since the category ID is known before contract instantiation, every contract can take it as a constructor argument without dependency cycles.

### Tracking NFTs

An NFT carried by a contract UTXO to identify itself is called a **tracking NFT**:

| Field | Meaning in a modular system |
| ----- | --------------------------- |
| Category | Which system the contract belongs to. |
| Capability | What the contract may do: `minting` (create new tokens), `mutable` (update state), `none` (fixed identity/state). |
| Commitment | Contract identifier within the system, its state, or both. |

Because `tokenCategory` [includes the capability](/docs/design/cashtokens#tokencategory-contains-the-nft-capability), one comparison checks both category and capability. For an immutable NFT, also check its commitment since the bare 32-byte category matches fungible-only UTXOs:

```solidity
// The treasury: a mutable NFT of the system category
require(tx.inputs[0].tokenCategory == category + 0x01);

// A function contract: an immutable NFT of the system category, with a one-byte identifier
require(tx.inputs[1].tokenCategory == category);
require(tx.inputs[1].nftCommitment == 0x02);
```

### Recreating Contracts

A persisting contract verifies its own continuation by checking up to five fields on the matching output: `lockingBytecode`, `tokenCategory` (which includes capability), `nftCommitment`, `value`, and `tokenAmount` (optional if the category has no fungible tokens). A helper function in a [shared file](/docs/language/contracts#importing-functions-and-constants-from-other-files) avoids repeating these checks across contracts:

```solidity title="shared.cash"
// Require that the UTXO at `index` is recreated unchanged at the same output index
function isRecreatedUnchanged(int index) returns (bool) {
    require(tx.outputs[index].lockingBytecode == tx.inputs[index].lockingBytecode);
    require(tx.outputs[index].tokenCategory == tx.inputs[index].tokenCategory);
    require(tx.outputs[index].nftCommitment == tx.inputs[index].nftCommitment);
    require(tx.outputs[index].tokenAmount == tx.inputs[index].tokenAmount);
    return tx.outputs[index].value == tx.inputs[index].value;
}
```

## Function Contracts

The most common modular pattern separates a system into a **top-level covenant** (holding funds and state) and a set of **function contracts** (one UTXO per operation, each with an immutable tracking NFT). Each transaction spends the top-level covenant alongside one function contract and returns the function contract unchanged, so unused operations never enter the transaction. These function contracts are also called *sidecar inputs* or *logic offloading*.

Below is a minimal treasury system using this pattern: anyone can deposit, and an administrator can withdraw up to a per-transaction limit.

### The Top-level Covenant

The treasury only enforces its own continuation and the presence of a function contract from its own category (read directly from its tracking NFT):

```solidity title="Treasury.cash"
// Mutable NFT commitment: bytes8 totalWithdrawn
contract Treasury() {
    function execute() {
        // The treasury always sits at input 0 and is recreated at output 0
        require(this.activeInputIndex == 0);
        require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
        require(tx.outputs[0].tokenCategory == tx.inputs[0].tokenCategory);

        // Input 1 must be a function contract: an immutable NFT of the treasury's own category
        bytes32 category = tx.inputs[0].tokenCategory.split(32)[0];
        require(tx.inputs[1].tokenCategory == category);

        // Fungible tokens of the category read as the same 32 bytes as an immutable NFT, so also
        // require the one-byte function identifier that only a function contract NFT carries
        require(tx.inputs[1].nftCommitment.length == 1);
    }
}
```

The function contract controls the treasury's updated value and state. Because the treasury holds a `mutable` NFT rather than `minting`, only immutable NFTs minted at genesis can act as function contracts.

:::caution
The treasury accepts *any* immutable NFT of its category with a one-byte commitment as a function contract. Keep user-facing tokens (like receipts or role tokens) in a separate category, or explicitly reject their commitment prefixes.
:::

### The Function Contracts

Each function contract checks that the treasury is at index 0, recreates itself at index 1, and enforces its operation's rules:

```solidity title="Deposit.cash"
import "./shared.cash";

// Immutable NFT commitment: 0x01
contract Deposit(bytes32 category) {
    function execute() {
        // Function contracts sit at input 1, next to the treasury at input 0
        require(this.activeInputIndex == 1);

        // Authenticate the treasury by its tracking NFT: a mutable NFT of the system category
        require(tx.inputs[0].tokenCategory == category + 0x01);

        // Return this function contract to output 1, unchanged
        require(isRecreatedUnchanged(1));

        // The rule this function enforces: the balance only goes up and the state stays the same
        require(tx.outputs[0].value >= tx.inputs[0].value);
        require(tx.outputs[0].nftCommitment == tx.inputs[0].nftCommitment);
    }
}
```

The withdraw function adds two things: it authenticates the caller with a [role token](#role-tokens) and it updates the treasury's state.

```solidity title="Withdraw.cash"
import "./shared.cash";

// Immutable NFT commitment: 0x02
contract Withdraw(bytes32 category, bytes32 adminCategory, int maxWithdrawal) {
    function execute() {
        require(this.activeInputIndex == 1);
        require(tx.inputs[0].tokenCategory == category + 0x01);
        require(isRecreatedUnchanged(1));

        // Authenticate the caller: input 2 holds the admin role token (an immutable NFT of the
        // admin category with commitment 0x01), and it is not burned
        require(tx.inputs[2].tokenCategory == adminCategory);
        require(tx.inputs[2].nftCommitment == 0x01);
        require(tx.outputs[2].tokenCategory == adminCategory);
        require(tx.outputs[2].nftCommitment == 0x01);

        // The rule this function enforces: withdraw at most maxWithdrawal per transaction...
        int withdrawn = tx.inputs[0].value - tx.outputs[0].value;
        require(withdrawn > 0 && withdrawn <= maxWithdrawal);

        // ...and record the running total in the treasury state
        int totalWithdrawn = int(tx.inputs[0].nftCommitment) + withdrawn;
        require(tx.outputs[0].nftCommitment == toPaddedBytes(totalWithdrawn, 8));
    }
}
```

To add a new operation, mint a function NFT to a new function contract — the treasury itself doesn't change. This is only possible at genesis, unless you keep a `minting` NFT. Because the treasury delegates all state and value rules, the function contracts are the security boundary of the system.

### Transaction Layout

Fixed input and output positions keep contracts small and make cross-contract assumptions explicit. Document the expected layout at the top of each contract:

```solidity
// Inputs:  00-Treasury, 01-Withdraw, 02-adminRoleToken
// Outputs: 00-Treasury, 01-Withdraw, 02-adminRoleToken, 03-withdrawnBch
```

Contracts that can appear at variable positions (like the [token sidecar](#token-sidecars) below) address their neighbours relative to `this.activeInputIndex` instead.

:::tip
Single-byte commitments from `0x01` to `0x10` compile to single-byte push opcodes. Use them for function and contract identifiers.
:::

### Building the Transaction

On the SDK side, every contract in the transaction is a separate `Contract` instance with its own unlocker, and the UTXO for each is found by its tracking NFT rather than by its address alone. Token categories are passed to constructors with their [byte order swapped](/docs/design/cashtokens#tokencategory-encoding).

```ts
import { Contract, TransactionBuilder } from 'cashscript';
import { decodeIntFromFixedBytes, encodeIntAsFixedBytes } from '@cashscript/utils';
import { binToHex, hexToBin, swapEndianness } from '@bitauth/libauth';

const treasury = new Contract(treasuryArtifact, [], { provider });
const withdraw = new Contract(
  withdrawArtifact,
  [swapEndianness(category), swapEndianness(adminCategory), 100_000n],
  { provider },
);

const [treasuryUtxos, withdrawUtxos, adminUtxos] = await Promise.all([
  treasury.getUtxos(),
  withdraw.getUtxos(),
  provider.getUtxos(adminAddress),
]);

// Find every contract UTXO by the NFT it carries
const treasuryUtxo = treasuryUtxos.find(utxo => utxo.token?.category === category);
const withdrawUtxo = withdrawUtxos.find(
  utxo => utxo.token?.category === category && utxo.token?.nft?.commitment === '02',
);
const adminUtxo = adminUtxos.find(
  utxo => utxo.token?.category === adminCategory && utxo.token?.nft?.commitment === '01',
);

// Compute the new treasury state
const amount = 50_000n;
const totalWithdrawn = decodeIntFromFixedBytes(hexToBin(treasuryUtxo.token.nft.commitment), 8) + amount;
const newCommitment = binToHex(encodeIntAsFixedBytes(totalWithdrawn, 8));

const txBuilder = new TransactionBuilder({ provider })
  .addInput(treasuryUtxo, treasury.unlock.execute())
  .addInput(withdrawUtxo, withdraw.unlock.execute())
  .addInput(adminUtxo, adminTemplate.unlockP2PKH())
  .addOutput({
    to: treasury.tokenAddress,
    amount: treasuryUtxo.satoshis - amount,
    token: { category, amount: 0n, nft: { capability: 'mutable', commitment: newCommitment } },
  })
  .addOutput({ to: withdraw.tokenAddress, amount: withdrawUtxo.satoshis, token: withdrawUtxo.token })
  .addOutput({ to: adminAddress, amount: adminUtxo.satoshis, token: adminUtxo.token })
  .addBchChangeOutputIfNeeded({ to: adminAddress, feeRate: 1.0 });
```

## Role Tokens

Instead of checking a signature, `Withdraw` checks for an NFT of `adminCategory` with commitment `0x01` — a **role token**. Whoever holds that NFT can authorize withdrawals. Compared to a hardcoded public key, role tokens are:

- **Simpler and cheaper.** A token comparison takes a few bytes and avoids signature checks.
- **Transferable and revocable.** Transfer the role by sending the NFT, or revoke it by burning it, without modifying any contracts.
- **Composable.** Any contract (a multisig, timelock, or governance covenant) can hold the role token without the consuming contracts knowing.

Multiple roles can share a category and be distinguished by commitment (e.g. `0x01` for admin, `0x02` for operator). Giving role tokens their own category keeps them separate from the system's function contracts.

:::caution
Because a role token authorizes any transaction it is spent in, the contract requiring it should handle its continuation. `Withdraw` requires the token to appear in the outputs so it isn't burned accidentally, while leaving the destination open so the role stays transferable.
:::

## Sharing State Between Contracts

Because every input can read every other input's NFT commitment, a stateful contract can share data with the rest of the system. For example, an oracle contract can update its commitment when signed by an oracle, and any other contract can read the latest price by including the oracle UTXO and returning it unchanged:

```solidity title="PriceOracle.cash"
import "./shared.cash";

// Mutable NFT commitment: bytes4 sequence, bytes4 price
contract PriceOracle(pubkey oraclePk) {
    function update(bytes8 message, datasig oracleSig) {
        require(this.activeInputIndex == 0);
        require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
        require(tx.outputs[0].tokenCategory == tx.inputs[0].tokenCategory);
        require(tx.outputs[0].value == tx.inputs[0].value);
        require(tx.outputs[0].tokenAmount == tx.inputs[0].tokenAmount);

        // Only accept newer messages signed by the oracle
        require(checkDataSig(oracleSig, message, oraclePk));
        bytes4 newSequence = message.split(4)[0];
        bytes4 currentSequence = tx.inputs[0].nftCommitment.split(4)[0];
        require(int(newSequence) > int(currentSequence));

        // The message becomes the new state
        require(tx.outputs[0].nftCommitment == message);
    }

    // Any transaction may include the oracle to read its price, as long as it is returned unchanged
    function share() {
        require(isRecreatedUnchanged(this.activeInputIndex));
    }
}
```

A contract that needs the price authenticates the oracle by its tracking NFT and reads the commitment:

```solidity
// The price oracle sits at input 2 and must be the real one
require(tx.inputs[2].tokenCategory == oracleCategory + 0x01);
int price = int(tx.inputs[2].nftCommitment.split(4)[1]);
```

Since the signed message is not bound to a specific feed, use a separate `oraclePk` per feed or include a feed identifier in the message. The oracle itself needs no knowledge of the contracts that read it.

## Token Sidecars

Because a UTXO can hold only one token category, a contract identified by a tracking NFT cannot also hold a second token (such as a stablecoin). A **token sidecar** solves this: a minimal second contract UTXO holds the other token category and must always be spent and recreated alongside its parent, while the parent's function contracts constrain its `tokenAmount`.

Sidecars created at genesis can authenticate their parent via a tracking NFT. Dynamically created pairs (such as per-user loans) can be **coupled by outpoint**: created at consecutive outputs of the same transaction and always recreated that way, so the sidecar verifies its parent sits right before it:

```solidity title="TokenSidecar.cash"
contract TokenSidecar() {
    function attach() {
        // The parent covenant is the input right before this one, and both come from the same transaction
        int parentIndex = this.activeInputIndex - 1;
        require(tx.inputs[this.activeInputIndex].outpointTransactionHash == tx.inputs[parentIndex].outpointTransactionHash);
        require(tx.inputs[this.activeInputIndex].outpointIndex == tx.inputs[parentIndex].outpointIndex + 1);

        // The pair only stays coupled if the parent is recreated right before this sidecar
        require(tx.outputs[parentIndex].lockingBytecode == tx.inputs[parentIndex].lockingBytecode);
        require(tx.outputs[parentIndex].tokenCategory == tx.inputs[parentIndex].tokenCategory);

        // Follow the parent: recreate this sidecar right after it, holding the same token category.
        // The token amount is left to the parent's function contracts, which must constrain it
        require(tx.outputs[this.activeInputIndex].lockingBytecode == tx.inputs[this.activeInputIndex].lockingBytecode);
        require(tx.outputs[this.activeInputIndex].tokenCategory == tx.inputs[this.activeInputIndex].tokenCategory);
        require(tx.outputs[this.activeInputIndex].nftCommitment == tx.inputs[this.activeInputIndex].nftCommitment);
        require(tx.outputs[this.activeInputIndex].value == tx.inputs[this.activeInputIndex].value);
    }
}
```

The parent performs the mirror outpoint check on the following input, so neither can be spent alone. This version requires the parent to persist; for parents that can close (like a ParyonUSD loan), recreate the sidecar only when the parent is recreated.

## Child Covenants

A top-level covenant with a `minting` NFT can dynamically spawn new **child covenants** — independent contract UTXOs with tracking NFTs carrying their initial state (e.g. per-borrower loans or per-period payout covenants). Unlike function contracts, child covenants are usually retired when their lifecycle ends.

When offloaded state only needs to be redeemed rather than act on its own, a user-held [receipt NFT](/docs/design/covenants#issuing-nfts-as-receipts) is simpler and needs no extra contract.

:::caution
Any contract holding a `minting` NFT must account for every output so no unauthorized NFTs of the system category can be minted. See [protecting the minting capability](/docs/design/cashtokens#protect-the-minting-capability).
:::

## Deploying a Modular System

All initial pieces of a modular system are typically created in one [genesis transaction](/docs/guides/deployment#genesis-transaction): the top-level covenant, each function contract with its identifier commitment, any sidecars or oracles, and the role tokens. Because the category ID is the txid of the spent `vout: 0` UTXO, it is known beforehand and can be passed to every contract's constructor.

Stateless function contracts and sidecars can be [duplicated freely](/docs/design/concurrency#modular-contract-functions) for concurrency, while stateful covenants require the strategies in [Contract Concurrency](/docs/design/concurrency). Always locate contract UTXOs by their tracking NFT (category and commitment), never by address alone.

:::note
Authenticating by category rather than bytecode also enables upgrades: a contract with a `minting` NFT and an authorized role token can issue new function contracts and retire old ones. Because this concentrates trust in that role, use it deliberately.
:::

## Design Checklist

- Authenticate neighbours by `tokenCategory` (plus `nftCommitment` for immutable NFTs, since bare categories also match fungible-only UTXOs).
- Enforce continuation on every persistent contract: `lockingBytecode`, `tokenCategory`, `nftCommitment`, `value`, and (if applicable) `tokenAmount`.
- Give each token in the system category a single, unambiguous meaning; isolate user-facing tokens in a separate category or with a distinct commitment prefix.
- Account for every output in contracts holding a `minting` NFT so no extra system NFTs can be created.
- Document fixed input and output positions in every contract and verify they match across the system.
- Give every tracking NFT a non-empty commitment so it cannot be confused with [empty NFTs](/docs/design/cashtokens#invisible-empty-nfts).
- [Verify the genesis transaction](/docs/guides/deployment#verifying-a-deployment) output by output so no unexpected address receives system tokens.

[paryon]: https://github.com/ParyonUSD/contracts
[moria]: https://moria.money/
[bchpump]: https://bchpump.cash/
[jedex]: https://github.com/bitjson/jedex#demonstrated-concepts
