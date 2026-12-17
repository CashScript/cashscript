# Compiler Optimisation Benchmark Suite

Reproducible compiler benchmarks spanning three real-world CashScript contract archetypes so optimisation PRs (e.g. `#472`, `#473`, `#474`, `#508`) can measure bytecode size, opcode / stack-management overhead, compile time, and live `BCH_2026_05` VM op-cost instead of relying on synthetic micro-benchmarks.

## Usage

```bash
# Run the full 3-archetype benchmark suite + live Cashtoo VM execution
pnpm bench:compiler

# Save a baseline JSON snapshot before making compiler changes
pnpm bench:compiler --json /tmp/baseline.json

# Compare your branch against a saved baseline (prints PR-ready Markdown diff)
pnpm bench:compiler --compare /tmp/baseline.json

# Filter by archetype or contract name
pnpm bench:compiler --filter cashtoo
pnpm bench:compiler --filter zk

# Include all 27 contracts from @paryonusd/contracts
pnpm bench:compiler --all-paryon

# Benchmark any external directory of .cash contracts
pnpm bench:compiler --dir path/to/contracts --normalize-pragma
```

## Metrics

- **Bytes**: Compiled script size in bytes (`asmToBytecode(artifact.bytecode).length`).
- **Opcodes**: Consensus opcode count via `@cashscript/utils`'s `countOpcodes()` (matches `cashc --opcount` and `Contract.opcount`; excludes data pushes and `OP_0`..`OP_16`).
- **Stack Ops / Introspection Ops**: Static count of stack-manipulation opcodes (`OP_PICK`, `OP_ROLL`, `OP_DUP`, `OP_TOALTSTACK`, etc.) and native introspection opcodes.
- **Live VM (`Cashtoo Ledger.Settle`)**: Evaluates `Ledger.Settle` under `BCH_2026_05` standard limits (`10,000 B` max unlocking bytecode and stack item). `178` payouts is the protocol ceiling where Cashtoo's single `settlementHash` preimage stack item fits within `10,000 B`. Note that because the VM op-cost budget scales with `(41 + unlockingBytecode.length) * 800`, a pure code-size reduction in non-`Settle` branches can lower `Max Unpadded Payouts` and raise `178-Payout Min Padding` by the same byte count even when total unlocking size (`Redeem Bytes + Min Padding`) is unchanged.

## Contract Archetypes

1. **DeFi multi-contract covenants (`DeFi (ParyonUSD v1)`)** — loaded from the `@paryonusd/contracts` devDependency (`Borrowing`, `Redemption`, `manageLoan`, `NewPeriodPool`, or all 27 with `--all-paryon`). Exercises introspection-heavy covenant checks, commitment slicing, and multi-function dispatch.
2. **Loop-heavy stateful protocol (`Loops (Cashtoo)`)** — `fixtures/cashtoo/{Setup,Ledger}.cash` from [`0353F40E/cashtoo`](https://gitlab.com/0353F40E/cashtoo) (rev 3.2, MIT-0). Exercises `for`-loop variable mutation and runs a live `BCH_2026_05` VM benchmark on `Ledger.Settle`.
3. **Deep-math ZK verifiers (`ZK (BN254)`)** — `fixtures/zk-bn254/{vkx,miller}.cash` and shared field libraries from [`mr-zwets/bch-zk-verifiers`](https://github.com/mr-zwets/bch-zk-verifiers) (ISC). Exercises deep stack/altstack pressure, large multi-return functions, and 32-byte field prime literals.
