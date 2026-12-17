# @cashscript/analysis

Analyses of CashScript contracts, with the command line tool `cashcheck`. Today: per-function spend summaries. A contract function is written from the point of view of one
input, but what it allows depends on the whole transaction. The summary answers, per function: which signatures it
checks, and for every input and output it mentions, which fields its checks constrain and how. It is built by
symbolic evaluation of the AST that `cashc` type-checks, and generates no code. Lints (CashScript#496) would become a
`lint` command of the same tool; there is deliberately no `verify` command, because nothing here is proven.

`@cashscript/analysis` is not published yet (`private: true`). Its API and its JSON format are not stable: they may change in
any release, the JSON with its `schemaVersion`.

The JSON is a presentation of true claims for a reader or a script. It does not promise to represent everything a
function does, so it is not the interface for further analysis: a check that reasons about every accepted transaction
has to build on the symbolic values inside the package, not on this output.

## Usage

In this repository, after `pnpm install` (which builds the packages):

```bash
cd packages/analysis
node dist/cashcheck-cli.js summary ../../examples/hodl_vault.cash               # text
node dist/cashcheck-cli.js summary ../../examples/hodl_vault.cash --json        # JSON, schemaVersion 2
node dist/cashcheck-cli.js summary ../../examples/hodl_vault.cash --function spend
```

The options `-S, --skip-enforce-function-parameter-types` and `-L, --skip-enforce-locktime-guard` are the cashc
options of the same name: pass the ones the contract is compiled with, since both change what the script checks.
The options used are printed in the text header and recorded in the JSON.

```ts
import { renderSummaryText, summarizeFile, summarizeString } from '@cashscript/analysis';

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
EscrowShared    escrow-shared.cash    (@cashscript/analysis VERSION, cashc VERSION)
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
                  tokenCategory    unconstrained (no recognised check at this index)
                  tokenAmount      unconstrained (no recognised check at this index)
                  nftCommitment    unconstrained (no recognised check at this index)
    outputs from 1 on: unconstrained (no recognised check at a fixed index)
  other checks
    hash160(pk) == arbiter
  observations
    [output-shared-by-inputs] output 0 is constrained from input values (value) at a fixed index, and the input count is not pinned to 1: two inputs of this contract may check the same output
```

## What a summary contains

The JSON (`schemaVersion` 2) starts with its provenance: the `@cashscript/analysis` and cashc versions, the compiler options, and
the SHA-256 of the contract source and of every imported source. Every value and condition is given twice: as
CashScript-like text, and as a structured term (`valueTerm`, `conditionTerms`, `expressionTerm`, index terms, with
locals under `definitionTerms`) that a tool can evaluate on a transaction. A value named both by a local of the
function and by a local of a helper it calls is shown under the function's name. Literals are always given in full in
the JSON; the text output shortens long ones. Then, per function:

- `accounting`: every `require` and time check of the function, and of every helper it calls, counted once per
  call site (as cashc inlines them): `checks` = `analysed` + `notAnalysed` + `unreachable`;
- the signature checks, and whether the key is a constant, or an argument compared with a constant;
- whether `this.activeInputIndex` is fixed (or one of a set), and the input and output count bounds; count checks
  not folded into a bound (`!=`, symbolic or conditional ones) are printed as written;
- per input and per output: every field a check constrains, with the operator, the value, its strength and every
  condition it holds under. Positions are keyed by the index in normal form (a constant, with a fixed active input
  index substituted; the active input index plus a constant; another expression plus a constant), so
  `out[0]` and `out[this.activeInputIndex]` under a pin of 0 are one position. Two positions whose indices cannot
  be told apart say so (`mayBeSameAs`);
- the outputs below a constant output-count bound that no check mentions at a fixed index, as ranges
  (`unmentionedOutputs`), and what holds for the outputs after the listed ones;
- time checks (including the `tx.locktime` guard the compiler injects), relations over several fields (value or
  token conservation, printed and not solved), and other checks. A relation is always listed under `relations`; on a
  field's row it appears only when no direct check constrains that field;
- the checks not analysed and the checks that cannot run, each with its source and the reason;
- observations (below).

### What each field entry means

Every field entry is exactly one of:

- `constrained`: a check the analysis recognised compares this field, or a part of it, with a value. The part is
  the `projection`: a byte range (`[1:5]`, `[0:32] (category id)`), `.length`, a cast (`int()`, `bool()`,
  `bytes()`), or a combination (`int([0:2])`); the comparison is then about that part, never about the whole field.
  The strength says with what: `constant` (literals, constants and constructor parameters), `copiedFromInput` (the
  same field of input `copiedFrom`, bare on both sides, which may itself be unchecked), `expression` (any other
  expression of the transaction), `functionArgument` (involves a value the spender chooses), `oneOf`, `inequality`,
  `exclusion` (`!=`) or `relation` (the field appears in a comparison over several fields, or in a disjunction).
  `condition` lists every condition the check holds under: branch conditions, the premise of `!A || B`, and for a
  check inside a counted loop, that the loop runs (`from < to`).
- `notAnalysed`: a check the analysis did not follow reads this field.
- `unconstrained`: no check the analysis recognised reads this field at this index. Checks at a position that may
  be the same input or output are listed in `checkedAt`. This does not mean the script accepts any value: see below.

A field is reported with every check on it combined: a field one statement leaves free may still be constrained by
another, and all the checks on a field (say an equality under a condition and an unconditional inequality) appear
together on that field's row.

Planned, and not reported today: two further states, once the source can express them. "Explicitly unchecked": the
author deliberately left a field free (this needs a language construct, see CashScript#527). "Delegated": the check
is intended to be enforced by another contract; this stays an assumption until a check across contracts
establishes it.

A position whose index is `i + k` for the counter `i` of a counted loop holds for every index the loop visits, from
the counter's start up to, not including, its bound; its conditions may mention `i` and nothing else from inside a
loop. A check whose range or conditions would depend on another loop's counter (an inner loop starting at an outer
counter, an inner loop that runs only for some outer iterations around a check on a fixed index) is not analysed.

### Observations

Observations are review prompts, not findings. On a system of several contracts a sibling contract often checks
what this one leaves open. Where an observation depends on something the source does not tell (the width of an
unsized `bytes` value, an index chosen by the spender), the message says so.

| id | raised when |
|---|---|
| `output-shared-by-inputs` | an output is constrained from input values, the active input index is not fixed, the input count is not pinned to 1, and the output index is not the active input index plus a constant: two inputs of this contract may check the same output |
| `recreated-output-fields-unconstrained` | an output with the locking bytecode of an input (a recreated contract) has a field no check establishes. Established: fixed by an equality (a constant, the same input field, an expression of the transaction), bounded by an inequality (`value >= in.value`), or set from a function argument that another unconditional check fixes. Listed: fields with no check at all, and fields with only a free function argument, another output, a part of the field, a condition or a relation |
| `category-exclusion-only` | an output's token category is constrained only by `!=` on the full `tokenCategory`, so some capability of the excluded category may still be allowed (with a 32-byte value: mutable and minting tokens), or the width of the excluded value cannot be told; an exclusion through the 32-byte category id excludes every capability and raises nothing |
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

The rules the analysis follows to keep this guarantee, and the test or mutant covering each, are in
[SOUNDNESS.md](SOUNDNESS.md).

**The guarantee: if the function accepts a transaction, every `constrained` entry, count bound, fixed or one-of
active input index, relation, other check, signature check (the signature is by the listed key; for `checkDataSig`,
over the listed message) and `tx.time` / `tx.locktime` check in its summary holds for that transaction, under the
entry's conditions** (and, for a loop position, for every index the loop visits). A `this.age` check holds as its
`sequenceLock` states it, not as written: for a literal or constant operand, OP_CHECKSEQUENCEVERIFY compares only the
low 16 bits of the operand, in blocks or (with bit 22 set) in units of 512 seconds, with the sequence number of the
input being spent, which must have bit 31 clear and the same type, and the transaction version must be at least 2;
an operand with bit 31 set disables the check (`disabled`, no claim). A `this.age` check whose operand is not a
literal or constant is listed as written and is **not covered** (`notCovered`). This is at the level of the source
as modelled, with cashc and the compiler options trusted; nothing is checked against the bytecode. The trusted base:

- cashc's parser, type checker and code generation (the summary reads the AST cashc compiles, not the bytecode);
- the compiler options given to the analysis being the ones the contract is compiled with;
- the analysis's own evaluation, which the tests compare with the VM (below).

Modelling limits, and what the summary does not say:

- `unconstrained` means that no recognised check reads the field at that index, not that any value is accepted.
  The script also fails on things no `require` states: a `split` or `slice` out of range, a failing cast, a division
  by zero, an arithmetic overflow. `require(a || b)` evaluates both `a` and `b` (OP_BOOLOR), so a failure inside
  `b` fails the script even when `a` holds; the same for `&&`.
- Casts are modelled as cashc emits them (`compileCast` in `packages/cashc/src/generation/utils.ts`): `int(bytes)`
  is OP_BIN2NUM, which maps several encodings to one number; `bool(int)` is OP_0NOTEQUAL, which maps every non-zero
  number to 1; `bytesN(int)` (and `toPaddedBytes`) is OP_NUM2BIN, injective; every unsafe cast and every other
  cast emits nothing and reads the same bytes as the new type. A comparison through any cast is reported as a
  constraint on the cast value (a projection that names the cast), never on the field itself, and never as
  `copiedFromInput`.
- A `checkSig` is reported with its key only. There is no model of the signature hash: nothing in the summary
  implies that a signature commits to the outputs or to any other part of the transaction.
- An operand of `this.age` that has bits other than 0-15 and 22 set (which the VM ignores) or bit 31 set (which
  disables the check) raises the observation `sequence-lock-operand`.
- It reports what is checked, not whether the check is right: `>=` where `>` was meant looks the same. Amounts and
  relations are printed, not solved.
- Each contract is summarised on its own: a sibling contract may enforce the rest.

Where the evaluation stops, it says so: a check inside a loop whose iterations depend on the transaction, a check
reading a variable that a loop changes, a check whose loop scope cannot be stated (above), helpers nested deeper
than 10 calls, a recursive call, and anything not modelled are listed under not analysed, with the fields they read
marked `notAnalysed`. A check whose conditions contradict each other, or that a constant condition rules out, is
listed as unreachable.

The analysis has a work budget per function (`analysisBudget`, `--budget`): an integer from 1 to 1,000,000, default
20,000, in units of one statement executed (helper bodies and unrolled loop iterations included) and 10 per check
recorded; a wall-clock guard (`timeLimitMs`, default 60 seconds) counts as running out of it. When it runs out,
nothing more is evaluated: the check being evaluated and every check after it are listed as not analysed with the
reason "analysis budget exceeded", a helper that did not finish has an unknown value, and no branch is folded on
what was computed. The summary says so: the function's `budgetExceeded` is true, and the text output prints
"ANALYSIS BUDGET EXCEEDED" under the check counts. A lower budget reduces precision and never manufactures a claim
(see [SOUNDNESS.md](SOUNDNESS.md)). A budget that is not such an integer is a usage error (exit code 1). The
call-depth limit (`maxCallDepth`, `--max-call-depth`, default 10), the unroll limit (`maxUnroll`, `--max-unroll`,
default 64) and the wall-clock guard (`timeLimitMs`, `--time-limit`) are options of both the API and the CLI. Every check is accounted for: the tests count the checks of every fixture, every repository
contract and 22 hand-counted constructs with an independent walk over the AST, and compare.

### What is tested against the VM

`test/vm-differential.test.ts` runs 136 contracts (`test/vm-specs.ts`: the shapes of five earlier reviews,
including every shape that made the summary claim too much, one shape per finding fixed since, nested loops, every
kind of cast, `this.age` operands, signatures, and the fixture contracts), each with an honest transaction and,
where a branch or a loop needs it, variants. On the VM of the SDK's `MockNetworkProvider`:

- **Semantic search.** Random changes near each honest transaction (amounts, recipients, tokens, commitments,
  arguments, sequence numbers, locktimes, extra or fewer inputs and outputs, a minting token source so tokens can
  appear); on every transaction the VM accepts, every claim of the summary is evaluated from its terms
  (`test/evaluate.ts`), and a false claim fails the test. A claim that mentions a loop counter out of scope, or a
  value the analysis did not follow, also fails it. This covers constrained entries of every strength
  (`constant`, `copiedFromInput`, `expression`, `functionArgument`, `oneOf`, `inequality`, `exclusion`,
  `relation`), unconditional, with branch conditions and `!A || B` premises, inside loops, and in loop positions
  with offsets; projections (ranges, `.length`, casts); every input field (including locking bytecode, outpoint and
  sequence number); count bounds and other count checks; the fixed and one-of active input index; relations, other
  checks, signature checks, `tx.time` checks and `this.age` sequence locks.
- **Mutation probes.** Each unconditional whole-field equality, count bound and fixed active input index is broken
  by a targeted change; the VM must reject it, and the failing require must be the one the claim comes from (the
  SDK's debugger names it). A permissive twin of the contract confirms each change is otherwise valid. Contracts
  marked so are also checked at their count bounds.
- **Coverage, per claim.** Every claim of every summary must have held on an accepted transaction with its
  conditions true (or been confirmed by an attributed probe), and every conditional claim must also have been met
  on an accepted transaction with its conditions false. A contract whose summary has no claim must be a
  claim-absence test that asserts what the summary does not claim.
- **Budget, clock and limit scan.** For the helper-heavy and loop-heavy contracts, the summary is made again at
  every budget from 1 to 40 and at 12 budgets spread up to the function's full cost, with the wall-clock guard
  forced (by a mocked clock) at each of the first 30 statements, and at call-depth and unroll limits from 0 to 4.
  Every claim of each such summary must hold on the accepted transactions, and the accounting must be complete. For
  the budget and the clock, every claim must also be a claim of the full analysis (possibly under more conditions),
  with one exception in presentation: a relation is shown on a field's row only while no direct check on that field
  is analysed, so that row entry can appear at a lower budget and not at the full one, while the relation itself
  stays under `relations`. No check may become unreachable, and `budgetExceeded` must be true exactly when the analysis stopped early. Under
  the call-depth and unroll limits a claim may take another, equally true form (a loop row instead of fixed rows, a
  row relative to the active input instead of a fixed one), so only its truth is checked. `BUDGET_SCAN_SMALL`,
  `BUDGET_SCAN_SAMPLES`, `CLOCK_SCAN` and `LIMIT_SCAN` set the scan.

The claim evaluator has its own unit tests (`test/evaluate.test.ts`), including that a claim with an unknown value or
an out-of-scope counter fails, and one with an unsupported operation never passes.

Not tested against the VM: observations, and `this.age` checks whose operand is not covered (they make no claim).
The number of random transactions per honest one is a constant (`VM_DIFFERENTIAL_TRIES`, default 120).

**Mutation run.** `pnpm --filter @cashscript/analysis run mutants` plants each bug of `scripts/mutants.json` in a copy
of the sources and runs the test suite on it: the mutants of the third, fourth and fifth reviews, one per bug class
found in all five reviews, and seven for running out of budget, 101 in all. 96 are killed. 5 survive, none unsound: two each remove
one of the two layers that give a helper cut short by the budget an unknown value (the other layer covers it;
removing both, the fourth review's bug, is killed), one folds `false && x` or `true || x` with an unknown `x`, which
is logically valid, and two change code no function reaches in that state (a constant guard on a fact, unrolling after
the budget ran out). They change no output in any scan, and each is marked `equivalent` with its reason in
`scripts/mutants.json`.

### Future work

- A stronger check: implication by the bytecode, with a symbolic executor over the compiled script showing that
  every `constrained` entry is implied by the script accepting. That removes cashc from the trusted base.
- A canonical JSON form (sorted keys, no rendered text) for diffing summaries across versions.
