import { binToHex } from '@bitauth/libauth';
import {
  Artifact,
  CompilerOptions,
  computeBytecodeFingerprintWithConstructorArgs,
  generateSourceMap,
  generateSourceTags,
  generateInlineRanges,
  optimiseBytecode,
  scriptToBytecode,
} from '@cashscript/utils';
import fs, { PathLike } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { generateArtifact } from './artifact/Artifact.js';
import { Ast } from './ast/AST.js';
import { checkVersionConstraints } from './ast/Pragma.js';
import { CashScriptErrorListener, MissingContractError } from './Errors.js';
import { CashScriptWarningListener, defaultWarningListener } from './Warnings.js';
import { parseCode, parsePragmas } from './parser.js';
import { createDiskResolver, createMemoryResolver, ImportResolver, resolveDependencies } from './dependency-resolution.js';
import { generateTarget } from './generation/generate.js';
import { FoldGlobalConstantsTraversal } from './semantic/FoldGlobalConstantsTraversal.js';
import SymbolTableTraversal from './semantic/SymbolTableTraversal.js';
import UnusedCodeWarningsTraversal from './semantic/UnusedCodeTraversal.js';
import TypeCheckTraversal from './semantic/TypeCheckTraversal.js';
import EnsureFinalRequireTraversal from './semantic/EnsureFinalRequireTraversal.js';
import EnsureFunctionsSafeTraversal from './semantic/EnsureFunctionsSafeTraversal.js';
import InjectLocktimeGuardTraversal from './semantic/InjectLocktimeGuardTraversal.js';
import DeadCodeEliminationTraversal from './semantic/DeadCodeEliminationTraversal.js';
import { LowerGlobalConstantsTraversal } from './semantic/LowerGlobalConstantsTraversal.js';
import { LowerStructsTraversal } from './semantic/LowerStructsTraversal.js';
import UncheckedPathWarningsTraversal from './semantic/UncheckedPathWarningsTraversal.js';
import RecordUnsafeCastsTraversal from './semantic/RecordUnsafeCastsTraversal.js';

export const DEFAULT_COMPILER_OPTIONS: CompilerOptions = {
  enforceFunctionParameterTypes: true,
  enforceLocktimeGuard: true,
};

export interface CompileOptions extends CompilerOptions {
  errorListener?: CashScriptErrorListener;
  warningListener?: CashScriptWarningListener;
}

export interface CompileStringOptions extends CompileOptions {
  files?: Record<string, string>;
}

/**
 * Compile a CashScript source string to an {@link Artifact}.
 *
 * @param code - The CashScript source code to compile.
 * @param compilerOptions - Optional compiler options that override the defaults.
 * @returns The compiled CashScript artifact, including ABI, bytecode and debug information.
 * @throws If the source code contains a syntax, semantic, or type error, or an import cannot be resolved.
 * @remarks Compilation warnings (e.g. unused variables) are passed to the `warningListener` compiler
 * option, or printed with `console.warn` when no listener is provided.
 */
export const compileString: (code: string, compilerOptions?: CompileStringOptions) => Artifact = compileStringInternal;

/**
 * Read a `.cash` source file from disk and compile it to an `Artifact`.
 *
 * Import directives are resolved from the filesystem: file paths (starting with './' or '../')
 * relative to the importing file's directory, and package imports (e.g. 'pkg/math.cash')
 * from node_modules directories, walking up from the importing file's directory.
 *
 * @param codeFile - The path to the `.cash` source file.
 * @param compilerOptions - Optional compiler options that override the defaults.
 * @returns The compiled CashScript artifact.
 * @throws If the file cannot be read, or if the source contains a compilation error.
 */
export const compileFile: (codeFile: PathLike, compilerOptions?: CompileOptions) => Artifact = compileFileInternal;

export interface InternalCompilerOptions extends CompilerOptions {
  disableInlining?: boolean;
}

export function compileStringInternal(
  code: string,
  compilerOptions: CompileStringOptions & InternalCompilerOptions = {},
): Artifact {
  const { files, ...remainingOptions } = compilerOptions;
  const resolver = createMemoryResolver(files ?? {});
  return compileCode(code, resolver, remainingOptions);
}

export function compileFileInternal(
  codeFile: PathLike,
  compilerOptions: CompileOptions & InternalCompilerOptions = {},
): Artifact {
  const filePath = codeFile instanceof URL ? fileURLToPath(codeFile) : codeFile.toString();
  const code = fs.readFileSync(filePath, { encoding: 'utf-8' });
  const resolver = createDiskResolver(path.dirname(filePath));
  return compileCode(code, resolver, compilerOptions);
}

function compileCode(
  code: string,
  resolver: ImportResolver,
  compilerOptions: CompileOptions & InternalCompilerOptions,
): Artifact {
  const { errorListener, warningListener, disableInlining } = compilerOptions;
  const mergedCompilerOptions = mergeCompilerOptions(compilerOptions);

  checkVersionConstraints(parsePragmas(code));

  // Lexing + parsing
  let ast = parseCode(code, errorListener);

  const sources = resolveDependencies(ast, resolver, errorListener);
  if (!ast.contract) throw new MissingContractError();

  const constructorParamLength = ast.contract.parameters.length;

  // Semantic analysis
  ast = ast.accept(new FoldGlobalConstantsTraversal()) as Ast;

  ast = ast.accept(new SymbolTableTraversal()) as Ast;
  ast = ast.accept(new UnusedCodeWarningsTraversal(warningListener ?? defaultWarningListener)) as Ast;

  ast = ast.accept(new TypeCheckTraversal()) as Ast;
  ast = ast.accept(new EnsureFunctionsSafeTraversal()) as Ast;
  ast = ast.accept(new EnsureFinalRequireTraversal()) as Ast;
  ast = ast.accept(new UncheckedPathWarningsTraversal(warningListener ?? defaultWarningListener)) as Ast;
  if (mergedCompilerOptions.enforceLocktimeGuard) {
    ast = ast.accept(new InjectLocktimeGuardTraversal()) as Ast;
  }

  // Record the lengths that unsafe casts rely on, which formal verifiers can prove
  ast = ast.accept(new RecordUnsafeCastsTraversal()) as Ast;

  // Lower packed commitment structs into standard bytes operations before code generation
  ast = ast.accept(new LowerStructsTraversal(mergedCompilerOptions.enforceFunctionParameterTypes)) as Ast;

  // Turn global constants into synthetic zero-argument functions, so they can share reachability analysis,
  // inlining, and VM function-ID assignment with user-defined functions
  ast = ast.accept(new LowerGlobalConstantsTraversal()) as Ast;

  // Dead-code elimination: drop global functions that are never invoked before code generation
  ast = ast.accept(new DeadCodeEliminationTraversal()) as Ast;

  // Code generation
  const generated = generateTarget(ast, { ...mergedCompilerOptions, disableInlining });

  // Bytecode optimisation
  const optimisationResult = optimiseBytecode(
    generated.script,
    generated.locationData,
    generated.consoleLogs,
    generated.requires,
    generated.sourceTags,
    generated.inlineRanges,
    constructorParamLength,
    undefined,
    generated.proofObligations,
  );

  const debug = {
    bytecode: binToHex(scriptToBytecode(optimisationResult.script)),
    sourceMap: generateSourceMap(optimisationResult.locationData),
    logs: optimisationResult.logs,
    requires: optimisationResult.requires,
    sourceTags: generateSourceTags(optimisationResult.sourceTags) || undefined,
    functions: generated.frames.length > 0 ? generated.frames : undefined,
    sources: Object.keys(sources).length > 0 ? sources : undefined,
    inlineRanges: generateInlineRanges(optimisationResult.inlineRanges) || undefined,
    ...(optimisationResult.proofObligations.length > 0 ? { proofObligations: optimisationResult.proofObligations } : {}),
  };

  const fingerprint = computeBytecodeFingerprintWithConstructorArgs(optimisationResult.script, constructorParamLength);

  return generateArtifact(ast, optimisationResult.script, code, debug, mergedCompilerOptions, fingerprint);
}

// Record only known options and fall back to defaults when an option is explicitly passed as undefined
function mergeCompilerOptions(compilerOptions: CompilerOptions): CompilerOptions {
  return {
    enforceFunctionParameterTypes:
      compilerOptions.enforceFunctionParameterTypes ?? DEFAULT_COMPILER_OPTIONS.enforceFunctionParameterTypes,
    enforceLocktimeGuard: compilerOptions.enforceLocktimeGuard ?? DEFAULT_COMPILER_OPTIONS.enforceLocktimeGuard,
  };
}
