import path from 'path';
import { CheckedSource, parseAndCheckFile, parseAndCheckString } from 'cashc/dist/frontend.js';
import type { SourceUnit } from './interpreter.js';
import { summarizeUnit } from './summary-output.js';
import type { CompilerOptionsUsed, ContractSummary, SummaryOptions } from './types.js';

export { FunctionNotFoundError } from './summary-output.js';

/**
 * Summarise every function of the contract in a `.cash` file: per input and output, which fields its checks
 * constrain and how, which checks could not be analysed, and observations worth a second look.
 *
 * @throws The compiler's error when the file does not compile; FunctionNotFoundError for an unknown function.
 */
export function summarizeFile(file: string, options: SummaryOptions = {}): ContractSummary {
  const compilerOptions = compilerOptionsOf(options);
  const checked = parseAndCheckFile(file, { ...compilerOptions, warningListener: ignoreWarnings });
  return summarizeUnit(toUnit(checked, path.basename(file)), compilerOptions, options.function, options.analysisBudget);
}

/**
 * Summarise a contract given as a string. Imports are resolved from `options.files`.
 *
 * @throws The compiler's error when the code does not compile; FunctionNotFoundError for an unknown function.
 */
export function summarizeString(code: string, options: SummaryOptions & { fileName?: string } = {}): ContractSummary {
  const compilerOptions = compilerOptionsOf(options);
  const checked = parseAndCheckString(code, { ...compilerOptions, files: options.files, warningListener: ignoreWarnings });
  return summarizeUnit(
    toUnit(checked, options.fileName ?? 'contract.cash'),
    compilerOptions,
    options.function,
    options.analysisBudget,
  );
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
