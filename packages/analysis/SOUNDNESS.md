# Soundness rules of the summary

The rules the analysis follows, written to be checked against the code. Each rule names the test or mutant
(`scripts/mutants.json`) that covers it. The guarantee they serve is in the README: if a function accepts a
transaction, every claim of its summary holds for that transaction. Every rule below is at the level of the source
as cashc type-checks it; nothing is checked against the bytecode.

**Design invariant: running out of analysis resources may reduce precision but never manufactures a guarantee.** A
lower budget may only move checks from analysed to not analysed (or keep a claim under more conditions); it never
changes a value, a condition, a count or reachability. Covered by the budget scan of `test/vm-differential.test.ts`
(every claim at a lower budget is a claim of the full analysis, possibly with more conditions, no new unreachable
check, and true on the VM) and mutants R4-1c, R4-1g, N06, N07, N23 (R4-1a, R4-1b, R4-1d to R4-1f each remove one
of several layers and are masked by the others).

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
| Arithmetic, comparisons (`int`) | both operands are constants; `/` and `%` not by zero | expression |
| Concatenation, `==`/`!=` on `bytes`, `.length` of a constant | both operands are constants | expression |
| `split`, `slice` | the operand and the bounds are constants and the bounds are in range | expression |
| `&&`, `||` | one operand is a constant, and the operand dropped cannot fail (OP_BOOLAND and OP_BOOLOR evaluate both) | kept whole, read as written |
| Casts | never | a cast term, reported as a projection when it is on a field |
| Introspection reads | never | `intro` |
| Helper calls | inlined per call site; the value is the helper's single unconditional `return` | `opaque` |
| Branch joins | the same value on both sides | `ite` |
| Loops | unrolled while the condition folds to a constant (up to the unroll limit); a counted loop evaluated once with a symbolic counter | every variable the loop changes is unknown |

A folded value is never stronger than the VM: anything the VM would fail on is not folded. Covered by soundness
"F6", "I4", M30, M31, M37, M41.

## When a check is unreachable

Only when (a) a branch condition folds to a constant (computed from constants only, before the budget ran out), (b)
the conditions of a fact contain a condition and its negation, or a condition folding to false (compared by
canonical key), or (c) a loop whose condition folds to false runs zero times. Covered by soundness "B3" and the
budget scan (no check is unreachable at a lower budget that is reachable at the full one), R4-1g.

## How conditions attach to facts

A fact carries every enclosing branch condition (the negation on the `else` side), the premise of `!A || B`, and its
loops. A value assigned in a branch is split into one fact per branch, each with its branch condition. In the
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
| `relation` | the expression holds (M27) |
| projection | the comparison holds of the range, `.length` or cast of the field, never of the field itself (M02, M11, M17, N20, N21) |
| count bound | `exact`, `min`, `max` from unconditional checks only; other count checks are listed with their conditions (M12, M25, D4, N18) |
| active input index | `fixed` and `oneOf` from unconditional checks only (M09, M26, M36, N19) |
| sequence lock (`this.age`) | as OP_CHECKSEQUENCEVERIFY enforces it: low 16 bits, type bit 22, disable bit 31, version 2 (R3-1a to R3-1c, N01 to N05, N24) |
| `tx.time` / `tx.locktime` | the comparison holds of the locktime (M23) |
| signature check | the signature is by the listed key; for `checkDataSig`, over the listed message (M22, N14) |

## What survives resource exhaustion

The work budget (statements and checks), the call-depth limit, the unroll limit, the expression-size cap and the
wall-clock guard. Facts recorded before the budget ran out stand: they were evaluated in full. From the moment it runs
out, no statement is executed, no check is recorded (including the one being evaluated), every helper returns an
unknown, no branch condition is folded or used, and the function's `budgetExceeded` is true. The other limits
produce unknowns at the point they apply. Covered by `test/limits.test.ts`, soundness "R4-1", the budget and limit
scan, and the R4-1 mutants.

## Known gaps

- Overflow of the VM's number range is not modelled: a folded constant may be one the VM would fail to compute, which
  only makes the check fail on the VM (no false claim).
- A field read only through a helper's return value inside a skipped subtree is not marked not analysed.
- The wall-clock guard makes a summary depend on the machine's speed near the time limit (only ever towards not
  analysed).
