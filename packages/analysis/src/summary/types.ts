// The public form of a summary. JSON.stringify of a ContractSummary is the JSON output; renderSummaryText formats
// the same object as text. Every value and condition is given twice: as CashScript-like text (`out[0].value`,
// `in[this.activeInputIndex].lockingBytecode`, local names explained under `definitions`) and as a structured term
// (`Term`, local names as `ref` terms explained under `definitionTerms`), which tools can evaluate. Literals are
// always given in full; the text output shortens long ones.
// This format is not stable yet: it may change in any release, with `schemaVersion` changing with it.

export const SUMMARY_SCHEMA_VERSION = 2;

export interface ContractSummary {
  schemaVersion: typeof SUMMARY_SCHEMA_VERSION;
  provenance: Provenance;
  contract: string;
  file: string;
  constructorParameters: Parameter[];
  functions: FunctionSummary[];
}

// What the summary was made from: the summary describes the source as compiled with these options
export interface Provenance {
  tool: '@cashscript/analysis';
  toolVersion: string;
  cashcVersion: string;
  compilerOptions: CompilerOptionsUsed;
  // the work budget of the analysis and its limits (see SummaryOptions)
  analysisBudget: number;
  maxCallDepth: number;
  maxUnroll: number;
  // the contract source and every imported source, with the SHA-256 of their text
  sources: Array<{ file: string; sha256: string }>;
}

export interface CompilerOptionsUsed {
  enforceFunctionParameterTypes: boolean;
  enforceLocktimeGuard: boolean;
}

export interface Parameter {
  name: string;
  type: string;
}

export interface SourceReference {
  file: string;
  line: number;
  column: number;
  text: string;
  // helper functions the check was inlined from, outermost first
  via?: string[];
}

export interface FunctionSummary {
  name: string;
  parameters: Parameter[];
  line: number;
  activeInputIndex: ActiveInputIndex;
  inputCount: CountSummary;
  outputCount: CountSummary;
  inputs: PositionSummary[];
  outputs: PositionSummary[];
  // the outputs after the last listed one
  furtherOutputs: FurtherOutputs;
  signatures: SignatureCheck[];
  timeChecks: Check[];
  relations: Check[];
  otherChecks: Check[];
  // checks the analysis did not follow; nothing is concluded from them
  notAnalysed: AccountedCheck[];
  // checks that cannot run: a constant condition rules them out, a loop runs zero times, or their path conditions
  // contradict each other
  unreachable: AccountedCheck[];
  observations: Observation[];
  loops: LoopSummary[];
  // the number of control paths through the function, counting if/else and inlined helpers (unrolled loops multiply)
  controlPaths: string;
  accounting: CheckAccounting;
  // names used in rendered expressions, with what they stand for
  definitions: Record<string, string>;
  definitionTerms: Record<string, Term>;
  // true when the analysis budget ran out: the summary then covers only what was evaluated before it did
  budgetExceeded: boolean;
  // the work the analysis did, in budget units
  analysisWork: number;
  // outputs below the output count bound that no check mentions at a fixed index, as ranges (both ends included)
  unmentionedOutputs: UnmentionedOutputs[];
}

// A value as a tree. `ref` names a local explained under `definitionTerms`; `loopCounter` is the counter of the
// loop `loopId` at `loopLine` (bound by the loop row of that loop); `unknown` is a value the analysis did not follow.
export type Term =
  | { t: 'int'; value: string }
  | { t: 'bytes'; hex: string }
  | { t: 'bool'; value: boolean }
  | { t: 'string'; value: string }
  | { t: 'constant'; name: string; value: Term }
  | { t: 'parameter'; name: string; kind: 'constructor' | 'argument'; type: string }
  | { t: 'activeInputIndex' }
  // tx.inputs.length, tx.outputs.length, tx.version, tx.locktime, this.activeBytecode
  | { t: 'global'; name: string }
  | { t: 'field'; io: 'in' | 'out'; field: string; index: Term }
  | { t: 'unary'; op: string; operand: Term }
  | { t: 'binary'; op: string; left: Term; right: Term }
  | { t: 'split'; value: Term; at: Term; part: number }
  | { t: 'slice'; value: Term; start: Term; end: Term }
  | { t: 'cast'; cast: CastOperation; value: Term }
  | { t: 'call'; name: string; args: Term[] }
  | { t: 'new'; name: string; args: Term[] }
  | { t: 'array'; elements: Term[] }
  | { t: 'if'; condition: Term; then: Term; else: Term }
  | { t: 'loopCounter'; name: string; loopLine: number; loopId: number }
  | { t: 'ref'; name: string }
  | { t: 'unknown'; text: string };

// What cashc emits for a cast: OP_NUM2BIN (int to bytesN), OP_0NOTEQUAL (int to bool), OP_BIN2NUM (bytes to int),
// or nothing (the same bytes read as the new type). `injective`: different operands give different results.
export interface CastOperation {
  type: string;
  from: string;
  unsafe: boolean;
  opcode: 'OP_NUM2BIN' | 'OP_0NOTEQUAL' | 'OP_BIN2NUM' | null;
  injective: boolean;
}

// The steps applied to a field before the comparison, in order: a byte range (split/slice with literal bounds), a
// range with other bounds, `.length`, a cast
export type ProjectionStep =
  | { kind: 'range'; from: number; to: number | null }
  | { kind: 'symbolicRange' }
  | { kind: 'length' }
  | { kind: 'cast'; cast: CastOperation };

export type ActiveInputIndex = { kind: 'free' } | { kind: 'fixed'; index: number } | { kind: 'oneOf'; indices: number[] };

export interface CountSummary {
  exact: number | null;
  min: number | null;
  max: number | null;
  // count checks not folded into exact/min/max: symbolic, conditional, or `!=`
  otherBounds: Check[];
}

export type PositionIndex =
  | { kind: 'fixed'; index: number }
  | { kind: 'activeRelative'; offset: number }
  | { kind: 'expression'; expression: string; term: Term }
  // the index `variable + offset` for every value of the counter of a counted loop: `from` up to, not including, `to`
  | {
      kind: 'loop';
      variable: string;
      offset: number;
      from: string;
      to: string;
      fromTerm: Term;
      toTerm: Term;
      line: number;
      loopId: number;
    };

export interface PositionSummary {
  index: PositionIndex;
  // short form of the index: `0`, `this.activeInputIndex+1`, `i`, ...
  label: string;
  // labels of other positions whose index may be the same input or output (it cannot be told apart statically):
  // checks listed there may apply here too
  mayBeSameAs?: string[];
  // how many more such positions there are, when more than ten
  mayBeSameAsMore?: number;
  fields: FieldSummary[];
  // fields read by a check (a right-hand side, a condition) without being constrained by it
  read: string[];
}

export type FieldName = 'lockingBytecode' | 'value' | 'tokenCategory' | 'tokenAmount' | 'nftCommitment' | string;

export interface FieldSummary {
  field: FieldName;
  entries: FieldEntry[];
}

// `unconstrained` means that no check the analysis recognised constrains this field at this index; it does not mean
// that the script accepts any value (see the README on implicit failures). `checkedAt` lists positions that may be
// the same input or output and have a check on this field.
export type FieldEntry =
  | ConstrainedEntry
  | { status: 'unconstrained'; checkedAt?: string[]; checkedAtMore?: number }
  | { status: 'notAnalysed'; reason: string };

export type Strength =
  | 'constant' // a literal, constant or constructor parameter, or a combination of them
  | 'copiedFromInput' // the same field of an input; that input may itself be unchecked
  | 'expression' // any other expression of the transaction
  | 'functionArgument' // an expression involving a function argument, which the spender chooses
  | 'oneOf' // equal to one of several values
  | 'inequality' // <, <=, >, >=
  | 'exclusion' // !=
  | 'relation'; // the field appears in a comparison over several fields, or in a disjunction

export type ConstrainedEntry = {
  status: 'constrained';
  // part of the field that is compared: `[0:32] (category id)`, `[32:] (capability)`, `[1:9]`, `.length`,
  // `int()`, `bool()`, ...; the comparison is about that part, not about the whole field
  projection?: string;
  projectionSteps?: ProjectionStep[];
  strength: Strength;
  // the input whose field it is copied from, for strength 'copiedFromInput'
  copiedFrom?: string;
  // the check applies when all of these hold: branch conditions, the premise of `!A || B`, and for a check inside
  // a counted loop (other than the loop of a loop row), that the loop runs: `from < to`
  condition?: string[];
  conditionTerms?: Term[];
  // lines of the loops the check sits in
  loops?: number[];
  source: SourceReference;
} & ({ operator: 'in'; values: string[]; valueTerms: Term[] } | { operator: string; value: string; valueTerm: Term });

// `mayBeSameAs`: positions whose index is not fixed and may be one of these outputs, so their checks may apply;
// `notAnalysedFields`: fields a check that was not analysed reads at an index it could not determine
export interface UnmentionedOutputs {
  from: number;
  to: number;
  mayBeSameAs?: string[];
  mayBeSameAsMore?: number;
  notAnalysedFields?: string[];
}

export type FurtherOutputs =
  | { kind: 'none'; reason: 'output count bound' }
  // with `loopFrom`, a counted loop (at line `line`) checks the outputs from `loopFrom` on
  | {
      kind: 'unconstrained';
      fromIndex: number;
      loopFrom?: number;
      line?: number;
      mayBeSameAs?: string[];
      mayBeSameAsMore?: number;
    }
  // a check that was not analysed reads these fields of outputs at indices it could not determine
  | { kind: 'notAnalysed'; fromIndex: number; fields: string[] }
  // a counted loop checks every output from `fromIndex` to the last one
  | { kind: 'loop'; fromIndex: number; line: number };

export interface SignatureCheck {
  kind: 'checkSig' | 'checkMultiSig' | 'checkDataSig';
  key: string;
  keyOrigin: 'constant' | 'argumentComparedWithConstant' | 'argument' | 'expression';
  // for keyOrigin 'argumentComparedWithConstant': the comparison, `hash160(pk) == owner`
  keyComparison?: string;
  message?: string;
  condition?: string[];
  loops?: number[];
  source: SourceReference;
  // the key (an array for checkMultiSig), the signature (an array for checkMultiSig) and the message, as terms
  keyTerm: Term;
  signatureTerm: Term;
  messageTerm?: Term;
  conditionTerms?: Term[];
}

export interface Check {
  expression: string;
  expressionTerm: Term;
  // `always true` (a value compared with itself) or `always fails`
  note?: string;
  condition?: string[];
  conditionTerms?: Term[];
  loops?: number[];
  source: SourceReference;
  // for a `this.age` check: what OP_CHECKSEQUENCEVERIFY enforces, which is not what the expression says
  sequenceLock?: SequenceLock;
}

// What `require(this.age >= n)` (OP_CHECKSEQUENCEVERIFY) enforces, from the bits of n (BIP68/BIP112 as the BCH VM
// implements them). Only the low 16 bits of n are compared, in blocks or (with bit 22 set) in units of 512 seconds,
// and bit 31 set disables the check. For `relative`, the VM enforces: the transaction version is at least 2, and the
// sequence number of the input being spent has bit 31 clear, bit 22 equal to that of n, and its low 16 bits at
// least `minimum`. `operandValid` is false when n has other bits set, which the VM ignores.
export type SequenceLock =
  | { kind: 'relative'; type: 'blocks' | 'time'; minimum: number; seconds?: number; operandValid: boolean }
  // bit 31 of n is set: the check passes whatever the sequence number
  | { kind: 'disabled' }
  // n is negative or longer than 5 bytes: the check always fails
  | { kind: 'fails' }
  // n is not a literal or constant: what is enforced depends on its bits, and is not covered by the guarantee
  | { kind: 'notCovered'; reason: string };

export interface AccountedCheck {
  reason: string;
  source: SourceReference;
  // the number of checks (call sites of a helper, paths through helpers) this entry stands for, when more than one;
  // `source.via` is that of the first
  occurrences?: number;
}

export type ObservationId =
  | 'output-shared-by-inputs'
  | 'recreated-output-fields-unconstrained'
  | 'category-exclusion-only'
  | 'category-only-input'
  | 'sequence-lock-operand';

export interface Observation {
  id: ObservationId;
  message: string;
  positions: string[];
  details?: Record<string, string | string[]>;
}

export interface LoopSummary {
  line: number;
  handling: 'unrolled' | 'counted' | 'dataDependent';
  iterations?: number;
  condition?: string;
}

// Every require and time check in the function and, per call site, in the helpers it calls (recursive calls count
// once each): checks = analysed + notAnalysed + unreachable. `complete` is false only when the analysis lost track
// of a check (a bug): that check is then listed as not analysed.
export interface CheckAccounting {
  checks: number;
  analysed: number;
  notAnalysed: number;
  unreachable: number;
  complete: boolean;
}

export interface SummaryOptions {
  // only this function
  function?: string;
  // the compiler options the contract is (or will be) compiled with; both default to true, as in cashc
  enforceFunctionParameterTypes?: boolean;
  enforceLocktimeGuard?: boolean;
  // imported files when summarising a string, by logical path
  files?: Record<string, string>;
  // the work the analysis may do per function, in units of one statement executed (helper bodies and unrolled
  // loop iterations included; a check reached costs 10). Once it runs out, nothing more is evaluated: the remaining
  // checks, and the check being evaluated when it ran out, are listed as not analysed with the reason "analysis
  // budget exceeded", and the function's `budgetExceeded` is true. An integer from 1 to 1,000,000; default 20,000.
  analysisBudget?: number;
  // how deep helper calls are followed (0 to 100, default 10) and how many iterations a loop with a constant bound
  // is unrolled (0 to 1024, default 64); mainly for tests
  maxCallDepth?: number;
  maxUnroll?: number;
  // a wall-clock guard in milliseconds (default 60,000): past it, the analysis stops as if the budget ran out
  timeLimitMs?: number;
}
