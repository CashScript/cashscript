---
title: Contract Concurrency
sidebar_label: Contract Concurrency
---

In the UTXO model, a UTXO can only be spent once. When a public covenant has a single UTXO and two users try to interact with it at the same time, only one transaction propagates and the other is discarded as a conflict. This is called **UTXO contention** and it's the core scalability challenge for Bitcoin Cash smart contracts. This guide covers practical, permissionless design patterns to enable concurrent contract usage.

## The Problem: Single-UTXO Bottleneck

Consider a simple minting contract with one UTXO. User A and User B both want to mint an NFT at the same time. Both build a transaction spending the same contract UTXO. Due to the [first-seen rule](/docs/guides/lifecycle#first-seen-rule), only one transaction propagates through the network and the other is rejected.

```
User A ─── tx spending UTXO #1 ──→ ✓ Accepted (first-seen)
User B ─── tx spending UTXO #1 ──→ ✗ Rejected (conflict)
```

This means a single-UTXO contract can only process one interaction every few seconds without running into conflicts. For any contract with public usage, this can degrade the user experience.

:::tip
As covered in the [Transaction Lifecycle](/docs/guides/lifecycle) guide, Bitcoin Cash supports unlimited unconfirmed transaction chains. In theory, users could take turns chaining transactions on the same UTXO. In practice, coordinating this is fragile and doesn't scale.
:::

## Solution: Peer-to-Peer Contracts

The simplest way to avoid UTXO contention is to avoid shared UTXOs entirely. In a **peer-to-peer contract**, each contract instance is created between specific participants with predetermined terms. Only those participants can spend the UTXO, so there is no public competition for it and no concurrency problem.

Many common contract types — escrows, vaults, multisig wallets, and derivatives — are naturally peer-to-peer and don't need threading. For example, [AnyHedge][anyhedge] locks BCH between two parties with predetermined terms, so thousands of independent contracts can exist simultaneously without contention.

Peer-to-peer design works when the participants and terms are fixed up front and there is no shared resource. When a contract must serve arbitrary public users against shared state, use the threading patterns below.

## Solution: Multi-Threaded Contracts

Create **multiple identical contract UTXOs**, each acting as an independent "thread". Because each thread is a separate UTXO, users can spend different threads in parallel without conflicting:

```
Thread 0  ──→  User A mints here
Thread 1  ──→  User B mints here
Thread 2  ──→  User C mints here
Thread 3  ──→  (available)
Thread 4  ──→  (available)
```

### Stateless vs Stateful Threads

How you design threads depends on whether your contract carries state. As is common when working with concurrency, it is easier to leverage it when you have a stateless system. Most of the complexity in concurrent systems comes from the stateful parts.

**Stateless threads** are the simplest case. The contract enforces rules but doesn't track any evolving state. You create multiple identical UTXOs and any of them can service any request.

**Stateful threads** carry state in the NFT commitment field. Each thread tracks its own state independently. The state across threads may drift and the system must be designed to tolerate this — see [Managing State Drift](#managing-state-drift) below.

Thread UTXOs are created during the [genesis transaction](/docs/guides/deployment). Each thread gets its own UTXO (and optionally an NFT with distinct state in its commitment field), all created in one atomic transaction. See the [Contract Deployment](/docs/guides/deployment) guide for details on setting up genesis transactions with multiple outputs.

## Random UTXO Selection

When a client needs to pick a thread, deterministic selection (always picking the first UTXO) defeats the purpose of having multiple threads since all users would contend for the same one. Instead, **randomly select** from available contract UTXOs:

```ts
const contractUtxos = await contract.getUtxos();

// Filter for the relevant UTXOs (e.g. minting capability)
const availableThreads = contractUtxos.filter(
  utxo => utxo.token?.nft?.capability === 'minting'
);

// Randomly select a thread
const randomIndex = Math.floor(Math.random() * availableThreads.length);
const selectedThread = availableThreads[randomIndex];
```

This distributes concurrent transactions across threads, minimizing the chance of collisions. When collisions do happen, they result in [competing transactions](/docs/guides/lifecycle#competing-transactions) where only one can be included — the other silently disappears.

:::tip
Random selection is the simplest approach and works well for client-side applications. For applications with a backend, you can implement smarter strategies like round-robin or least-recently-used.
:::

### Handling Collisions

Collisions still happen occasionally, causing the network provider to reject the transaction because the chosen UTXO is already spent. Detect this error (e.g. `NetworkProviderMempoolConflictError` or `NetworkProviderMissingInputsError`), re-fetch the UTXOs, select a different thread, and rebuild the entire transaction.

Note that in a [WalletConnect](/docs/guides/walletconnect) flow with `broadcast: true`, the user's wallet handles broadcasting and sees the conflict error directly, so the user will need to retry the action in the dapp.

## Modular Contract Functions

The [function contract](/docs/design/modular#function-contracts) pattern from Modular Contract Design also has significant concurrency benefits. By separating contract logic into independent function contracts (each identified by an NFT commitment), users only contend on the main covenant when they need to modify shared state. The function contract UTXOs can each be duplicated independently, so different operation types can run in parallel without blocking each other.

:::note
This pattern is most valuable for complex contracts with many functions. For simpler contracts like a minting contract, putting all logic in one contract is perfectly fine.
:::

## Choosing the Number of Threads

The number of threads depends on how many concurrent users you are realistically designing for. More threads means less contention, but more threads adds complexity to deployment and increases ongoing costs for stateful threads.

Consider these factors when deciding:

- **Stateless contracts** can have more threads freely, since there is no state drift concern and threads are interchangeable.
- **Stateful contracts** benefit from fewer threads, since each thread evolves its state independently and users or the application must keep them in sync.
- **Contracts with shared resources** like a liquidity pool present a trade-off: splitting into persistent threads fragments the resource across them.

For contracts with shared resources, this fragmentation can be significant. [Cauldron][cauldron], a BCH DEX, illustrates the tension well: each liquidity provider creates their own independent contract UTXO ("micro-pool"), which looks like natural threading. But to get good price execution, a swap transaction needs to aggregate many of these micro-pools as inputs in a single transaction — so two concurrent swaps will still conflict on shared inputs, and the separate UTXOs don't actually help with concurrency.

This is a fundamental trade-off for DEX designs: combining liquidity for better execution works against splitting UTXOs for concurrency. The [accumulate-and-merge](#accumulate-and-merge-threading) model is one approach that addresses this by periodically merging threads back together for batch settlement.

:::caution
Depending on your contract design, the number of threads may be fixed at deployment and cannot be changed later. Plan your thread count carefully based on realistic usage estimates before deploying.
:::

### Cost Considerations

The one-time dust cost of creating thread UTXOs is negligible, and stateless threads have no ongoing maintenance cost since users pay fees when interacting with them. The main cost to plan for is **ongoing update fees for stateful threads** maintained by a service — for example, 5 oracle threads updated every 10 minutes require over 260,000 transactions per year.

## Managing State Drift

When stateful contracts have multiple threads, each thread's state evolves independently. Consider whether state drift is acceptable for your use case — if it isn't, threading may not be the right approach. When it is acceptable, there are strategies to minimize it:

- **User incentive to update**: If users benefit from having the latest state (e.g., they avoid paying extra fees by updating), they will naturally keep threads current.
- **Lazy updates**: Allow any user to update a thread's state as part of their transaction. The contract validates the update is correct but doesn't require it to happen on a specific schedule. This serves as a useful fallback, but you should not rely on external users to keep your system in sync — a dedicated transaction service is typically needed to ensure threads stay up to date.

:::caution
State drift is the most dangerous aspect of concurrent contract design. Analyze how likely drift is to occur, what happens when a thread's state lags behind, and ensure the contract logic remains safe in that scenario.
:::

## Accumulate-and-Merge Threading

The [Jedex][jedex] spec (Joint-Execution Decentralized Exchange) demonstrates a different concurrency model where threads are **ephemeral rather than persistent**. Instead of threads operating independently forever, multiple thread covenants collect user orders in parallel during an accumulation phase. At the end of a tick period, any user can trigger a lifecycle transaction that merges all threads back into a single covenant for batch settlement, and new threads are created for the next cycle.

```
         ┌─── Thread 0 ──── orders ───┐
Users ───┤─── Thread 1 ──── orders ───┤──→ Merge ──→ Settle ──→ Recreate threads
         ├─── Thread 2 ──── orders ───┤
         └─── Thread 3 ──── orders ───┘
```

This model highlights two patterns useful beyond DEXes:

- **Offloading state to users**: users receive receipt NFTs containing their order details, so settlement only needs the receipt and settlement price rather than tracking per-user state on-chain.
- **Ephemeral child covenants**: a new payout covenant is spawned per settlement period so users can redeem at any time without accumulating unbounded state in the main covenant.

:::tip
Accumulate-and-merge suits systems that must reconcile against shared state (like a liquidity pool). For systems where threads stay independent, persistent threads are simpler.
:::

## Real-World Examples

The [CashNinjas minting contract][cashninjas-mint] is an open-source production example of the multi-threaded minting pattern. It uses interleaved numbering across configurable threads (5 by default), with each thread tracking its mint count in the NFT commitment field. The contract is only 163 bytes of bytecode, demonstrating that the threading pattern adds minimal overhead to the contract itself — the complexity lives in the setup and client-side thread selection rather than in the on-chain logic.

## Putting It Together

A concurrent contract system typically combines these steps:

1. **Identify bottlenecks**: determine which contracts see concurrent usage and which must stay single-threaded.
2. **Split into threads**: create multiple UTXOs for parallel contracts at deployment.
3. **Separate concerns**: use modular function contracts to maximize parallel surface area.
4. **Random selection**: pick randomly from available threads on the client side and retry on conflict.
5. **Manage drift**: analyze and mitigate state drift across stateful threads.

For adversarial considerations around multi-threaded systems — such as intentional double-spends or targeted contention attacks — see the [Adversarial Analysis](/docs/guides/adversarial) guide.

[anyhedge]: https://anyhedge.com
[cauldron]: https://www.cauldron.quest
[jedex]: https://github.com/bitjson/jedex
[cashninjas-mint]: https://github.com/cashninjas/minting-contract
