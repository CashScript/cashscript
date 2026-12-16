# Soundness rules of the summary

The rules the analysis follows, written to be checked against the code. Each rule names the test or mutant
(`scripts/mutants.json`) that covers it. The guarantee they serve is in the README: if a function accepts a
transaction, every claim of its summary holds for that transaction. Every rule below is at the level of the source
as cashc type-checks it; nothing is checked against the bytecode.

**Design invariant: running out of analysis resources may reduce precision but never manufactures a guarantee.** A
lower budget may only move checks from analysed to not analysed (or keep a claim under more conditions); it never
changes a value, a condition, a count or reachability. One exception is presentation only: a relation is shown on a
field's row only while no direct check on that field is analysed, so that row entry can appear at a lower budget and
not at the full one; the relation itself is listed under `relations` at every budget. Covered by the budget scan of
`test/vm-differential.test.ts` (every claim at a lower budget is a claim of the full analysis, possibly with more conditions, no new unreachable
check, and true on the VM), the same assertions with the wall-clock guard forced at each of the first 30 statements,
and mutants R4-1b, R4-1c, R4-1e, R4-1f, R4-1g, N06, N07, N23, X11, X17 (R4-1a and R4-1d are equivalent: each removes
one of two layers that give an unfinished helper an unknown value, and the other layer covers it). Under the
call-depth and unroll limits the invariant is weaker: a claim may take another, equally true form (a loop row instead
of fixed rows, a row relative to the active input instead of a fixed one), so the scan only checks that it is true.

## What a symbolic value denotes

| Value | Denotes |
|---|---|
| `int`, `bytes`, `bool`, `str` | the literal |
| `const` | the value of a global constant |
| `param` | the constructor parameter or the function argument of this spend |
| `activeIndex` | `this.activeInputIndex` |
| `nullary` | `tx.inputs.length`, `tx.outputs.length`, `tx.version`, `tx.locktime`, `this.activeBytecode` |
| `intro` | that field of the input or output at that index (the script fails if it does not exist) |
| `un`, `bin`, `split`, `slice`, `cast`, `call`, `new`, `array` | what the VM computes for the operation (the script fails where the VM fails) |
| `ite c a b` | `a` when `c` holds, else `b` (a variable assigned in a branch) |
| `loopVariable` (counter) | the counter's value in the current iteration of its loop; meaningful only inside that loop |
| `loopVariable` (other), `loopResult` | **unknown**: a variable a loop changes, inside or after the loop |
| `opaque` | **unknown**, with the reason: a helper that did not finish (budget, depth limit, recursion, a return inside a branch or not reached), an expression past the size cap, an unsupported node, an unresolved name |

**Unknown propagates.** An operation with an unknown operand is not folded and stays an expression containing the
unknown; a condition containing an unknown is never folded and never eliminates a branch; a check whose expression,
index, value, condition, or enclosing loop bound contains an unknown is listed as not analysed, with the reason the
unknown carries (`unknownPart` in classify.ts). Covered by M16, M19, M20, R4-1g, and the evaluator test
"fails a claim that contains an unknown value" (a claim may never contain one).

## When folding is valid

| Operation | Folded to a constant when | Otherwise |
|---|---|---|
| Arithmetic, comparisons (`int`) | both operands are constants; `/` and `%` not by zero, truncating towards zero (E1, X01, X02) | expression |
| Concatenation, `==`/`!=` on `bytes`, `.length` of a constant | both operands are constants; equality compares every byte, `.length` counts bytes (E2, X06, X07) | expression |
| `==`/`!=` on `bool` | both operands are constants (E3, X22) | expression |
| `split`, `slice` | the operand and the bounds are constants and the bounds are in range (soundness "X01, X03", X03) | expression |
| `&&`, `||` | one operand is a constant, and the operand dropped cannot fail (OP_BOOLAND and OP_BOOLOR evaluate both) (E3, soundness "I4", X04) | kept whole, read as written |
| Casts | never | a cast term, reported as a projection when it is on a field |
| Introspection reads | never | `intro` |
| Helper calls | inlined per call site; the value is the helper's single unconditional `return` | `opaque` (recursion: T5, X16; depth limit: X15) |
| Branch joins | the same value on both sides | `ite` |
| Loops | unrolled while the condition folds to a constant (up to the unroll limit); a counted loop evaluated once with a symbolic counter | every variable the loop changes is unknown |

A folded value is never stronger than the VM: anything the VM would fail on is not folded. Covered by soundness
"F6", "I4", M30, M31, M37, M41.

## When a check is unreachable

Only when (a) a branch condition folds to a constant (computed from constants, or by an `&&`/`||` whose constant
operand decides it and whose other operand cannot fail, before the budget ran out: E3, E7, T1, R4-1f), (b)
the conditions of a fact contain a condition and its negation, or a condition folding to false (compared by
canonical key), or (c) a loop whose condition folds to false runs zero times, decided before the budget ran out (a
`for` whose init runs out of budget leaves its body not analysed, even when its condition is a constant that does not
read the init: nothing evaluated after the budget ran out is trusted; W5). Covered by soundness "B3" and the
budget scan (no check is unreachable at a lower budget that is reachable at the full one), R4-1g.

## How conditions attach to facts

A fact carries every enclosing branch condition (the negation on the `else` side), the premise of `!A || B`, and its
loops. A condition that folds to true is dropped, from a fact (`dedupeGuards`) and from the loop conditions of a claim
(a true condition constrains nothing; a condition folds only under the folding rules above). A value assigned in a
branch (an `ite` term) is split into one fact per branch, each with its branch condition, only when it decides an
index or is a whole side of a comparison, and up to four levels deep; otherwise it stays an `ite` term in the claim,
which the evaluator evaluates as such. In the
summary, a counted loop adds `from < to` unless the fact is about the loop's own index; a loop whose bounds would
depend on another loop's counter makes the fact not analysed. Two facts merge only when they are equal except for
one condition and its exact negation. Covered by M01, M05, M08, M10, M13, M14, M21, M22, M27, M40, M42.

## What each claim asserts about an accepted transaction

| Claim | Asserts |
|---|---|
| `constant`, `expression`, `functionArgument` (`==`) | the field (or its projection) equals the value, evaluated on the same transaction |
| `copiedFromInput` | the field equals the same field of input `copiedFrom`, bare on both sides (M28, R2-3) |
| `inequality`, `exclusion` | the comparison holds |
| `oneOf` | the field equals one of the values (M24) |
| `within(x, a, b)` | `a <= x` and `x < b` (M31) |
| `relation` | the expression holds (M27). A relation on a field is shown on that field's row only when no direct check constrains it; it is always listed under `relations` |
| projection | the comparison holds of the range, `.length` or cast of the field, never of the field itself (M02, M11, M17, N20, N21) |
| count bound | `exact`, `min`, `max` from unconditional checks only; other count checks are listed with their conditions (M12, M25, D4, N18) |
| active input index | `fixed` and `oneOf` from unconditional checks only (M09, M26, M36, N19) |
| sequence lock (`this.age`) | as OP_CHECKSEQUENCEVERIFY enforces it: low 16 bits, type bit 22, disable bit 31, version 2 (R3-1a to R3-1c, N01 to N05, N24); `fails` (a negative or over-long operand): no accepted transaction reaches the check (N05); `disabled`: no claim |
| `tx.time` / `tx.locktime` | the comparison holds of the locktime (M23) |
| signature check | the signature is by the listed key; for `checkDataSig`, over the listed message (M22, N14) |

## Rules that decide presentation only

These fold, eliminate or label without changing what a claim asserts; the claim itself is checked by the rules above.

- **Self-comparison** (classify.ts, `classifyComparison`): a value compared with itself (same canonical key) is not a
  constraint; it is listed under other checks with the note "always true" (`==`, `<=`, `>=`) or "always fails"
  (the other operators), and the evaluator checks it as written (soundness "I1").
- **Index normal form and pin substitution** (analysis.ts `rowKey`, values.ts `linearIndex`): positions are keyed by
  the index as a constant, the active input index, or another base, plus a constant; a fixed active input index is
  substituted only when it comes from an unconditional check. Two indices with the same normal form are one position
  (M04, soundness "rows of one output").
- **May-be-same** (summary-output.ts `provablyDistinct`): two positions are told apart only when both indices are
  different constants, the active input index with different offsets, the same base with different offsets, or a
  constant below the constant start of a loop row; otherwise each lists the other (N16).
- **Signature key provenance** (summary-output.ts `signatureCheck`, `keyComparison`): `constant` when the key reads no
  transaction field, argument or unknown; `argumentComparedWithConstant` only when an unconditional check compares the
  key, or its `hash160`/`sha256`/`hash256`, with a constant (soundness "X19", X19); otherwise `argument` or
  `expression`. The comparison itself is an other check, evaluated as written.
- **Strength labels** other than `copiedFromInput` (classify.ts `strengthOf`): `exclusion` for `!=`, `inequality` for
  the order operators, `constant` when the value reads nothing from the transaction, the arguments or an unknown,
  `functionArgument` when it involves an argument, `expression` otherwise. The operator and value carry the claim
  (N22).

## What survives resource exhaustion

The work budget (statements and checks), the call-depth limit, the unroll limit, the expression-size cap and the
wall-clock guard. Facts recorded before the budget ran out stand: they were evaluated in full. From the moment it runs
out, no statement is executed, no check is recorded (including the one being evaluated), every helper returns an
unknown, no branch condition is folded or used, and the function's `budgetExceeded` is true. The wall-clock guard is
the same event (soundness "X17", the clock scan, X11, X17). The other limits produce unknowns at the point they apply;
an unknown loop bound makes the checks in that loop not analysed (soundness "X18", X18). Covered by
`test/limits.test.ts`, soundness "R4-1", the budget, clock and limit scans, and the R4-1 mutants.

## Known gaps

- Overflow of the VM's number range is not modelled: a folded constant may be one the VM would fail to compute, which
  only makes the check fail on the VM (no false claim).
- A field read only through a helper's return value inside a skipped subtree is not marked not analysed.
- The wall-clock guard makes a summary depend on the machine's speed near the time limit (only ever towards not
  analysed).
