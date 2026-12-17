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

/**
 * The checked AST of a contract, its source code, and the sources of every file it imports, keyed by logical
 * import path.
 */
export interface CheckedSource {
  ast: Ast;
  code: string;
  sources: Record<string, string>;
}

/**
 * Run the compiler front end on a CashScript source string: parse, resolve imports, fold global constants,
 * build the symbol table, type check, run the semantic checks and inject the locktime guard where the compiler
 * options ask for it. No code is generated.
 *
 * @param code - The CashScript source code to check.
 * @param compilerOptions - The same options as {@link compileString}.
 * @returns The checked AST and the imported sources.
 * @throws The same errors as {@link compileString} for code that does not compile.
 */
export function parseAndCheckString(code: string, compilerOptions: CompileStringOptions = {}): CheckedSource {
  const { files, ...remainingOptions } = compilerOptions;
  return checkCode(code, createMemoryResolver(files ?? {}), remainingOptions);
}

/**
 * Run the compiler front end on a `.cash` file, resolving imports from the filesystem as {@link compileFile} does.
 *
 * @param codeFile - The path to the `.cash` source file.
 * @param compilerOptions - The same options as {@link compileFile}.
 * @returns The checked AST and the imported sources.
 * @throws The same errors as {@link compileFile} for code that does not compile.
 */
export function parseAndCheckFile(codeFile: PathLike, compilerOptions: CompileOptions = {}): CheckedSource {
  const { code, resolver } = readCodeFile(codeFile);
  return checkCode(code, resolver, compilerOptions);
}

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
  const { code, resolver } = readCodeFile(codeFile);
  return compileCode(code, resolver, compilerOptions);
}

function readCodeFile(codeFile: PathLike): { code: string; resolver: ImportResolver } {
  const filePath = codeFile instanceof URL ? fileURLToPath(codeFile) : codeFile.toString();
  const code = fs.readFileSync(filePath, { encoding: 'utf-8' });
  return { code, resolver: createDiskResolver(path.dirname(filePath)) };
}

function compileCode(
  code: string,
  resolver: ImportResolver,
  compilerOptions: CompileOptions & InternalCompilerOptions,
): Artifact {
  const { disableInlining } = compilerOptions;
  const mergedCompilerOptions = mergeCompilerOptions(compilerOptions);

  const { ast: checkedAst, sources } = checkCode(code, resolver, compilerOptions);
  const constructorParamLength = checkedAst.contract!.parameters.length;

  // Turn global constants into synthetic zero-argument functions, so they can share reachability analysis,
  // inlining, and VM function-ID assignment with user-defined functions
  let ast = checkedAst.accept(new LowerGlobalConstantsTraversal()) as Ast;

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
  };

  const fingerprint = computeBytecodeFingerprintWithConstructorArgs(optimisationResult.script, constructorParamLength);

  return generateArtifact(ast, optimisationResult.script, code, debug, mergedCompilerOptions, fingerprint);
}

// The front end, shared by compilation and external analyses. It ends with the locktime guard injection because the
// guard is a check the compiled contract enforces; what follows (lowering constants, dead-code elimination) only
// reshapes the AST for code generation.
function checkCode(code: string, resolver: ImportResolver, compilerOptions: CompileOptions): CheckedSource {
  const { errorListener, warningListener } = compilerOptions;
  const mergedCompilerOptions = mergeCompilerOptions(compilerOptions);

  checkVersionConstraints(parsePragmas(code));

  // Lexing + parsing
  let ast = parseCode(code, errorListener);

  const sources = resolveDependencies(ast, resolver, errorListener);
  if (!ast.contract) throw new MissingContractError();

  // Semantic analysis
  ast = ast.accept(new FoldGlobalConstantsTraversal()) as Ast;

  ast = ast.accept(new SymbolTableTraversal()) as Ast;
  ast = ast.accept(new UnusedCodeWarningsTraversal(warningListener ?? defaultWarningListener)) as Ast;

  ast = ast.accept(new TypeCheckTraversal()) as Ast;
  ast = ast.accept(new EnsureFunctionsSafeTraversal()) as Ast;
  ast = ast.accept(new EnsureFinalRequireTraversal()) as Ast;
  if (mergedCompilerOptions.enforceLocktimeGuard) {
    ast = ast.accept(new InjectLocktimeGuardTraversal()) as Ast;
  }

  return { ast, code, sources };
}

// Record only known options and fall back to defaults when an option is explicitly passed as undefined
function mergeCompilerOptions(compilerOptions: CompilerOptions): CompilerOptions {
  return {
    enforceFunctionParameterTypes:
      compilerOptions.enforceFunctionParameterTypes ?? DEFAULT_COMPILER_OPTIONS.enforceFunctionParameterTypes,
    enforceLocktimeGuard: compilerOptions.enforceLocktimeGuard ?? DEFAULT_COMPILER_OPTIONS.enforceLocktimeGuard,
  };
}
