# cashlint

Per-function spend summaries of CashScript contracts. A contract function is written from the point of view of one
input, but what it allows depends on the whole transaction. The summary answers, per function: which signatures it
checks, and for every input and output it mentions, which fields its checks constrain and how. It is built by
symbolic evaluation of the AST that `cashc` type-checks, and generates no code. Lints may follow (see
CashScript#496).

`cashlint` is not published yet (`private: true`). Its API and its JSON format are not stable: they may change in
any release, the JSON with its `schemaVersion`.

## Usage

In this repository, after `pnpm install` (which builds the packages):

```bash
cd packages/cashlint
node dist/cashlint-cli.js summary ../../examples/hodl_vault.cash               # text
node dist/cashlint-cli.js summary ../../examples/hodl_vault.cash --json        # JSON, schemaVersion 1
node dist/cashlint-cli.js summary ../../examples/hodl_vault.cash --function spend
```

The options `-S, --skip-enforce-function-parameter-types` and `-L, --skip-enforce-locktime-guard` are the cashc
options of the same name: pass the ones the contract is compiled with, since both change what the script checks.
The options used are printed in the text header and recorded in the JSON.

```ts
import { renderSummaryText, summarizeFile, summarizeString } from 'cashlint';

const summary = summarizeFile('Escrow.cash', { enforceLocktimeGuard: true });
console.log(renderSummaryText(summary));
JSON.stringify(summary); // the JSON output
```

The exit code is 0 when the summary was produced, whatever it says, and 1 for usage errors, missing files and
contracts that do not compile. Errors that are not about the input are bugs, printed with an `Internal error:`
prefix.

## Sample output

For `test/fixtures/observations/escrow-shared.cash` (the test suite checks that this is what the tool prints):

<!-- sample-output: observations/escrow-shared.cash -->
```text
EscrowShared    escrow-shared.cash    (cashlint VERSION, cashc VERSION)
  compiler options: function parameter types enforced on, locktime guard on

EscrowShared.spend(pubkey pk, sig s)    escrow-shared.cash:3
  checks           4 (4 analysed, 0 not analysed, 0 unreachable); control paths 1
  signatures
    checkSig with pk (argument, where hash160(pk) == arbiter)
  active input     not fixed
  inputs           count: not constrained
    [this.activeInputIndex] read only: value
  outputs          count: not constrained
    [0]           lockingBytecode  == LockingBytecodeP2PKH(buyer)   [constant]
                  value            == in[this.activeInputIndex].value - 1000   [expression]
                  tokenCategory    unconstrained (no recognised check)
                  tokenAmount      unconstrained (no recognised check)
                  nftCommitment    unconstrained (no recognised check)
    outputs from 1 on: unconstrained (no recognised check)
  other checks
    hash160(pk) == arbiter
  observations
    [output-shared-by-inputs] output 0 is constrained from input values (value) at a fixed index, and the input count is not pinned to 1: two inputs of this contract may check the same output
```

## What a summary contains

The JSON starts with its provenance: the cashlint and cashc versions, the compiler options, and the SHA-256 of the
contract source and of every imported source. Then, per function:

- `accounting`: every `require` and time check of the function, and of every helper it calls, counted once per
  call site (as cashc inlines them): `checks` = `analysed` + `notAnalysed` + `unreachable`;
- the signature checks, and whether the key is a constant, or an argument compared with a constant;
- whether `this.activeInputIndex` is fixed, and the input and output count bounds; count checks not folded into a
  bound (`!=`, symbolic or conditional ones) are printed as written;
- per input and per output: every field a check constrains, with the operator, the value (rendered as CashScript,
  local names explained under `definitions`, long literals shortened in the text output only), its strength and
  every condition it holds under;
- the outputs within a constant output-count bound that no check mentions, and what holds for the outputs after
  the listed ones;
- time checks (including the `tx.locktime` guard the compiler injects), relations over several fields (value or
  token conservation, printed and not solved), and other checks;
- the checks not analysed and the checks that cannot run, each with its source and the reason;
- observations (below).

### What each field entry means

Every field entry is exactly one of:

- `constrained`: a check the analysis recognised compares this field (or a part of it: `projection`) with a value.
  The strength says with what: `constant` (literals, constants and constructor parameters), `copiedFromInput`
  (the same field of input `copiedFrom`, which may itself be unchecked), `expression` (any other expression of the
  transaction), `functionArgument` (involves a value the spender chooses), `oneOf`, `inequality`, `exclusion`
  (`!=`) or `relation` (the field appears in a comparison over several fields, or in a disjunction). `condition`
  lists every condition the check holds under: branch conditions, the premise of `!A || B`, and "the loop at line L
  runs at least once" for a check inside a loop.
- `notAnalysed`: a check the analysis did not follow reads this field.
- `unconstrained`: no check the analysis recognised reads this field. This does not mean the script accepts any
  value: see below.

A row whose index is `i + k` for the counter `i` of a counted loop holds for every index the loop visits, from the
counter's start up to, not including, its bound. Outputs a loop may not reach are listed on their own.

### Observations

Observations are review prompts, not findings. On a system of several contracts a sibling contract often checks
what this one leaves open. Where an observation depends on something the source does not tell (the width of an
unsized `bytes` value, an index chosen by the spender), the message says so.

| id | raised when |
|---|---|
| `output-shared-by-inputs` | an output is constrained from input values, the active input index is not fixed, the input count is not pinned to 1, and the output index is not the active input index plus a constant: two inputs of this contract may check the same output |
| `recreated-output-fields-unconstrained` | an output with the locking bytecode of an input (a recreated contract) has fields no check fixes; a field set from a function argument, from another output, by an inequality or under a condition is listed as only partly constrained |
| `category-exclusion-only` | an output's token category is constrained only by `!=`; says whether the comparison goes through the 32-byte category id (all capabilities excluded) or compares the full `tokenCategory` (with a 32-byte value, mutable and minting tokens are not excluded) |
| `category-only-input` | an input is identified only by its token category: fungible tokens and any immutable NFT of the category match |

A width stated from a type declaration is only checked by the script for function arguments that are used, with
function parameter types enforced; a constructor parameter is never checked, and the message then says "declared
as".

## Soundness

The summary is made by symbolic evaluation of the type-checked AST: locals are bound to symbolic values, helper
functions are inlined per call site, both sides of an `if` are evaluated under their condition, loops with a
constant bound are unrolled, and strictly counted loops (`i < E` or `i <= E`, `i = i + 1` as the only change to
`i`) are evaluated once for a symbolic counter. Every other loop is evaluated once with its variables unknown, and
its checks are not analysed.

The direction of the guarantee: **if the function accepts a transaction, every `constrained` entry holds for it**,
under its conditions. This is at the level of the source as modelled, with cashc and the compiler options trusted;
nothing is checked against the bytecode. The trusted base:

- cashc's parser, type checker and code generation (the summary reads the AST cashc compiles, not the bytecode);
- the compiler options given to cashlint being the ones the contract is compiled with;
- cashlint's own evaluation, which the tests compare with the VM (below).

What the summary does not say:

- `unconstrained` means that no recognised check reads the field, not that any value is accepted. The script also
  fails on things no `require` states: a `split` or `slice` out of range, a failing cast, a division by zero, an
  arithmetic overflow. `require(a || b)` evaluates both `a` and `b` (OP_BOOLOR), so a failure inside `b` fails the
  script even when `a` holds; the same for `&&`. Casts such as `int(bytes)` (OP_BIN2NUM) map several encodings to
  one number, so a check through a cast constrains the field less than the same check on the raw bytes.
- A `checkSig` is reported with its key only. There is no model of the signature hash: nothing in the summary
  implies that a signature commits to the outputs or to any other part of the transaction.
- It reports what is checked, not whether the check is right: `>=` where `>` was meant looks the same. Amounts and
  relations are printed, not solved.
- Each contract is summarised on its own: a sibling contract may enforce the rest.

Where the evaluation stops, it says so: a check inside a loop whose iterations depend on the transaction, a check
reading a variable that a loop changes, helpers nested deeper than 10 calls, a recursive call, and anything not
modelled are listed under not analysed, with the fields they read marked `notAnalysed`. A check whose conditions
contradict each other, or that a constant condition rules out, is listed as unreachable. Every check is accounted
for: the tests count the checks of every fixture and repository contract independently from the AST and compare.

### What is tested against the VM

`test/vm-differential.test.ts` builds an honest transaction for each of about 70 contracts (the shapes of an earlier
review, the shape of every soundness finding fixed since, and the fixture contracts) and evaluates it with the VM
through the SDK's `MockNetworkProvider`. Then, for each claim below, it changes the transaction so the claim is
false and checks that the VM rejects it; a permissive twin of the contract confirms that the changed transaction is
otherwise valid:

- an output or input field `constrained` with `==` to a whole field, without a condition, of strength `constant`,
  `copiedFromInput`, `expression` or `functionArgument`: at a fixed index, at the active input index plus a
  constant, and at every index of a loop row that runs from a constant to `tx.outputs.length`;
- the input and output count bounds;
- a fixed active input index.

Not tested against the VM: entries with a condition, a projection or the strengths `oneOf`, `inequality`,
`exclusion` and `relation`; signature checks; time checks; observations.

### Future work

- A stronger check: implication by the bytecode, with a symbolic executor over the compiled script showing that
  every `constrained` entry is implied by the script accepting. That removes cashc from the trusted base.
- A canonical JSON form (sorted keys, no rendered text) for diffing summaries across versions.
