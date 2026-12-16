// The programmatic API. It is not stable yet: functions, options and the summary format (see `schemaVersion`) may
// change in any release.
export { summarizeFile, summarizeString, FunctionNotFoundError } from './summary/index.js';
export { renderSummaryText } from './summary/render-text.js';
export {
  SUMMARY_SCHEMA_VERSION,
  type AccountedCheck,
  type ActiveInputIndex,
  type Check,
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
  type Provenance,
  type SignatureCheck,
  type SourceReference,
  type Strength,
  type SummaryOptions,
} from './summary/types.js';
export { runCli, type CliOutput } from './cli.js';
