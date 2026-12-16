// The public form of a summary. JSON.stringify of a ContractSummary is the JSON output; renderSummaryText formats
// the same object as text. Values are rendered CashScript-like expressions: `out[0].value`,
// `in[this.activeInputIndex].lockingBytecode`, and local names explained under `definitions`.
// This format is not stable yet: it may change in any release, with `schemaVersion` changing with it.

export const SUMMARY_SCHEMA_VERSION = 1;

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
  tool: 'cashlint';
  toolVersion: string;
  cashcVersion: string;
  compilerOptions: CompilerOptionsUsed;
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
}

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
  | { kind: 'expression'; expression: string }
  // the index `variable + offset` for every value of the counter of a counted loop: `from` up to, not including, `to`
  | { kind: 'loop'; variable: string; offset: number; from: string; to: string; line: number };

export interface PositionSummary {
  index: PositionIndex;
  // short form of the index: `0`, `this.activeInputIndex+1`, `i`, ...
  label: string;
  fields: FieldSummary[];
  // fields read by a check (a right-hand side, a condition) without being constrained by it
  read: string[];
}

export type FieldName = 'lockingBytecode' | 'value' | 'tokenCategory' | 'tokenAmount' | 'nftCommitment' | string;

export interface FieldSummary {
  field: FieldName;
  entries: FieldEntry[];
}

// `unconstrained` means that no check the analysis recognised constrains this field; it does not mean that the
// script accepts any value (see the README on implicit failures)
export type FieldEntry = ConstrainedEntry | { status: 'unconstrained' } | { status: 'notAnalysed'; reason: string };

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
  // part of the field that is compared: `[0:32] (category id)`, `[32:] (capability)`, `[1:9]`, `.length`, ...
  projection?: string;
  strength: Strength;
  // the input whose field it is copied from, for strength 'copiedFromInput'
  copiedFrom?: string;
  // the check applies when all of these hold: branch conditions, the premise of `!A || B`, and "the loop at line
  // L runs at least once" for a check inside a loop that is not about the loop's own index
  condition?: string[];
  // lines of the loops the check sits in
  loops?: number[];
  source: SourceReference;
} & ({ operator: 'in'; values: string[] } | { operator: string; value: string });

export type FurtherOutputs =
  | { kind: 'none'; reason: 'output count bound' }
  // with `loopFrom`, a counted loop (at line `line`) checks the outputs from `loopFrom` on
  | { kind: 'unconstrained'; fromIndex: number; loopFrom?: number; line?: number }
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
}

export interface Check {
  expression: string;
  // `always true` (a value compared with itself) or `always fails`
  note?: string;
  condition?: string[];
  loops?: number[];
  source: SourceReference;
}

export interface AccountedCheck {
  reason: string;
  source: SourceReference;
}

export type ObservationId =
  | 'output-shared-by-inputs'
  | 'recreated-output-fields-unconstrained'
  | 'category-exclusion-only'
  | 'category-only-input';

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
}
