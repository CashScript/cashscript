import { binToHex } from '@bitauth/libauth';
import {
  asmToScript,
  DebugFrame,
  encodeInt,
  FullLocationData,
  generateInlineRanges,
  generateSourceMap,
  generateSourceTags,
  LogEntry,
  Op,
  optimiseBytecode,
  OptimiseBytecodeResult,
  parseSourceTags,
  ProofObligation,
  RequireStatement,
  Script,
  scriptToAsm,
  scriptToBytecode,
  SourceTagEntry,
} from '@cashscript/utils';
import { Ast, ContractNode, FunctionDefinitionNode, SourceFileNode } from '../ast/AST.js';
import type { InternalCompilerOptions } from '../compiler.js';
import GenerateTargetTraversal, { CompilerInlineRange } from './GenerateTargetTraversal.js';
import { collectFunctionCalls, isRecursive, shouldInline } from './inlining.js';
import ScriptEmitter from './ScriptEmitter.js';
import { end, start } from './utils.js';

export interface GeneratedTarget {
  script: Script;
  locationData: FullLocationData;
  consoleLogs: LogEntry[];
  requires: RequireStatement[];
  sourceTags: SourceTagEntry[];
  inlineRanges: CompilerInlineRange[];
  proofObligations: ProofObligation[];
  frames: DebugFrame[];
}

export function generateTarget(ast: Ast, compilerOptions: InternalCompilerOptions): GeneratedTarget {
  const emitter = new ScriptEmitter(ast.contract!.parameters.length);
  const frames = defineGlobalFunctions(ast, emitter, compilerOptions);

  const traversal = new GenerateTargetTraversal(compilerOptions, emitter);
  ast.contract = traversal.visit(ast.contract!) as ContractNode;

  mergeInlinedDebugInfo(
    traversal.inlineRanges,
    traversal.requires,
    traversal.consoleLogs,
    emitter.sourceTags,
    traversal.proofObligations,
    emitter.ipOffset,
  );

  // Minimally encode output by going Script -> ASM -> Script
  const script = asmToScript(scriptToAsm(emitter.output));

  return {
    script,
    locationData: emitter.locationData,
    consoleLogs: traversal.consoleLogs,
    requires: traversal.requires,
    sourceTags: emitter.sourceTags,
    inlineRanges: traversal.inlineRanges,
    proofObligations: traversal.proofObligations,
    frames,
  };
}

function defineGlobalFunctions(
  node: SourceFileNode,
  emitter: ScriptEmitter,
  compilerOptions: InternalCompilerOptions,
): DebugFrame[] {
  // Assign function IDs to recursive functions first
  const recursiveFunctions = node.functions.filter(isRecursive);
  recursiveFunctions.forEach((func, functionId) => {
    node.symbolTable!.getFromThis(func.name)!.setFunctionId(functionId);
  });

  const reachableCalls = [node.contract!, ...node.functions].flatMap((n) => collectFunctionCalls(n));
  const definedFunctions: Array<{ func: FunctionDefinitionNode; compiledResult: OptimiseBytecodeResult }> = [];
  let nextFunctionId = recursiveFunctions.length;

  node.functions.forEach((func) => {
    const symbol = node.symbolTable!.getFromThis(func.name)!;
    const compiledResult = compileGlobalFunctionBody(func, compilerOptions);

    // If the function should be inlined, we ONLY update the symbol
    if (shouldInline(symbol, compiledResult, reachableCalls, nextFunctionId, compilerOptions)) {
      symbol.setInlinedBytecode(compiledResult.script, buildDebugFrame(func, compiledResult));
      return;
    }

    // If the function ID is not yet assigned, we assign it (skipped for recursive functions which were assigned above)
    if (symbol.functionId === undefined) {
      symbol.setFunctionId(nextFunctionId);
      nextFunctionId += 1;
    }

    // Pre-assigned recursive functions and non-inlined functions should be defined
    definedFunctions[symbol.functionId!] = { func, compiledResult };
  });

  // Emit definitions in ID order so debug.functions[n] corresponds to the n-th define site (id n).
  const frames: DebugFrame[] = [];
  definedFunctions.forEach(({ func, compiledResult }, functionId) => {
    frames.push(buildDebugFrame(func, compiledResult, functionId));
    emitter.emit([scriptToBytecode(compiledResult.script), encodeInt(BigInt(functionId))], start(func));
    emitter.emit(Op.OP_DEFINE, end(func));
  });

  // Inlined callables are documented as id-less frames after the defined ones
  node.functions
    .flatMap((func) => node.symbolTable!.getFromThis(func.name)!.inlinedFrame ?? [])
    .forEach((frame) => frames.push(frame));

  return frames;
}

export function compileGlobalFunctionBody(
  func: FunctionDefinitionNode,
  compilerOptions: InternalCompilerOptions,
): OptimiseBytecodeResult {
  const emitter = new ScriptEmitter(0);
  const traversal = new GenerateTargetTraversal(compilerOptions, emitter);
  traversal.compileGlobalFunction(func);

  mergeInlinedDebugInfo(
    traversal.inlineRanges,
    traversal.requires,
    traversal.consoleLogs,
    emitter.sourceTags,
    traversal.proofObligations,
    0,
  );

  return optimiseBytecode(
    emitter.output,
    emitter.locationData,
    traversal.consoleLogs,
    traversal.requires,
    emitter.sourceTags,
    traversal.inlineRanges,
    0,
    undefined,
    traversal.proofObligations,
  );
}

function buildDebugFrame(node: FunctionDefinitionNode, optimised: OptimiseBytecodeResult, functionId?: number): DebugFrame {
  return {
    id: functionId,
    name: node.name,
    kind: node.constant ? ('constant' as const) : undefined,
    inputs: node.parameters.map((parameter) => ({
      name: parameter.name,
      type: parameter.type.toString(),
      ...(parameter.structName ? { struct: parameter.structName } : {}),
    })),
    bytecode: binToHex(scriptToBytecode(optimised.script)),
    sourceMap: generateSourceMap(optimised.locationData),
    sourceTags: generateSourceTags(optimised.sourceTags) || undefined,
    sourceFile: node.sourceFile,
    logs: optimised.logs,
    requires: optimised.requires,
    inlineRanges: generateInlineRanges(optimised.inlineRanges) || undefined,
    ...(optimised.proofObligations.length > 0 ? { proofObligations: optimised.proofObligations } : {}),
  };
}

function mergeInlinedDebugInfo(
  inlineRanges: CompilerInlineRange[],
  requires: RequireStatement[],
  consoleLogs: LogEntry[],
  sourceTags: SourceTagEntry[],
  proofObligations: ProofObligation[],
  ipOffset: number,
): void {
  inlineRanges.forEach(({ startIp, frame, line }) => {
    requires.push(
      ...frame.requires.map((entry) => ({
        ...entry,
        ip: entry.ip + startIp,
        line,
      })),
    );

    consoleLogs.push(
      ...frame.logs.map((entry) => ({
        ...entry,
        ip: entry.ip + startIp,
        data: entry.data.map((item) => (typeof item === 'string' ? item : { ...item, ip: item.ip + startIp })),
        line,
      })),
    );

    // Source tags use opcode indices rather than ips, which excludes the constructor arguments
    const startIndex = startIp - ipOffset;
    sourceTags.push(
      ...parseSourceTags(frame.sourceTags ?? '').map((entry) => ({
        ...entry,
        startIndex: entry.startIndex + startIndex,
        endIndex: entry.endIndex + startIndex,
      })),
    );

    if (frame.proofObligations && frame.proofObligations.length > 0) {
      proofObligations.push(
        ...frame.proofObligations.map((entry) => ({
          ...entry,
          ip: entry.ip + startIp,
        })),
      );
    }
  });

  // Restore overall program order, since the merged entries were appended after this program's own
  requires.sort((a, b) => a.ip - b.ip);
  consoleLogs.sort((a, b) => a.ip - b.ip);
  sourceTags.sort((a, b) => a.startIndex - b.startIndex);
  proofObligations.sort((a, b) => a.ip - b.ip);
}
