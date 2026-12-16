// The programmatic API. It is not stable yet: functions, options and the summary format (see `schemaVersion`) may
// change in any release.
export {
  summarizeFile,
  summarizeString,
  FunctionNotFoundError,
  InvalidOptionError,
  MAX_ANALYSIS_BUDGET,
} from './summary/index.js';
export { renderSummaryText } from './summary/render-text.js';
export {
  SUMMARY_SCHEMA_VERSION,
  type AccountedCheck,
  type ActiveInputIndex,
  type Check,
  type CastOperation,
  type CheckAccounting,
  type CompilerOptionsUsed,
  type ConstrainedEntry,
  type ContractSummary,
  type CountSummary,
  type FieldEntry,
  type FieldName,
  type FieldSummary,
  type FunctionSummary,
  type FurtherOutputs,
  type LoopSummary,
  type Observation,
  type ObservationId,
  type Parameter,
  type PositionIndex,
  type PositionSummary,
  type ProjectionStep,
  type SequenceLock,
  type Provenance,
  type SignatureCheck,
  type SourceReference,
  type Strength,
  type SummaryOptions,
  type Term,
  type UnmentionedOutputs,
} from './summary/types.js';
export { runCli, type CliOutput } from './cli.js';
