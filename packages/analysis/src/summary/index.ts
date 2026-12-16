import path from 'path';
import { CheckedSource, parseAndCheckFile, parseAndCheckString } from 'cashc/dist/frontend.js';
import { AnalysisLimits, DEFAULT_LIMITS, SourceUnit } from './interpreter.js';
import { summarizeUnit } from './summary-output.js';
import type { CompilerOptionsUsed, ContractSummary, SummaryOptions } from './types.js';

export { FunctionNotFoundError } from './summary-output.js';

// An option outside its range: the analysis budget and limits must be positive integers
export class InvalidOptionError extends Error {}

// The largest budget accepted: a contract can still take minutes near it
export const MAX_ANALYSIS_BUDGET = 1_000_000;

/**
 * Summarise every function of the contract in a `.cash` file: per input and output, which fields its checks
 * constrain and how, which checks could not be analysed, and observations worth a second look.
 *
 * @throws The compiler's error when the file does not compile; FunctionNotFoundError for an unknown function.
 */
export function summarizeFile(file: string, options: SummaryOptions = {}): ContractSummary {
  const compilerOptions = compilerOptionsOf(options);
  const checked = parseAndCheckFile(file, { ...compilerOptions, warningListener: ignoreWarnings });
  return summarizeUnit(toUnit(checked, path.basename(file)), compilerOptions, options.function, limitsOf(options));
}

/**
 * Summarise a contract given as a string. Imports are resolved from `options.files`.
 *
 * @throws The compiler's error when the code does not compile; FunctionNotFoundError for an unknown function.
 */
export function summarizeString(code: string, options: SummaryOptions & { fileName?: string } = {}): ContractSummary {
  const compilerOptions = compilerOptionsOf(options);
  const limits = limitsOf(options);
  const checked = parseAndCheckString(code, { ...compilerOptions, files: options.files, warningListener: ignoreWarnings });
  return summarizeUnit(toUnit(checked, options.fileName ?? 'contract.cash'), compilerOptions, options.function, limits);
}

function limitsOf(options: SummaryOptions): AnalysisLimits {
  return {
    budget: checkedLimit('analysisBudget', options.analysisBudget, DEFAULT_LIMITS.budget, 1, MAX_ANALYSIS_BUDGET),
    callDepth: checkedLimit('maxCallDepth', options.maxCallDepth, DEFAULT_LIMITS.callDepth, 0, 100),
    unroll: checkedLimit('maxUnroll', options.maxUnroll, DEFAULT_LIMITS.unroll, 0, 1024),
    timeLimitMs: checkedLimit('timeLimitMs', options.timeLimitMs, DEFAULT_LIMITS.timeLimitMs, 1, 3_600_000),
  };
}

function checkedLimit(name: string, value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new InvalidOptionError(`${name} must be an integer from ${min} to ${max}, not ${value}`);
  }
  return value;
}

function compilerOptionsOf(options: SummaryOptions): CompilerOptionsUsed {
  return {
    enforceFunctionParameterTypes: options.enforceFunctionParameterTypes ?? true,
    enforceLocktimeGuard: options.enforceLocktimeGuard ?? true,
  };
}

function toUnit(checked: CheckedSource, fileName: string): SourceUnit {
  return { ast: checked.ast, code: checked.code, sources: checked.sources, fileName };
}

// the summary is about checks, unused-variable warnings are the compiler's business
const ignoreWarnings = (): void => undefined;
