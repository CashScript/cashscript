import { binToHex } from '@bitauth/libauth';
import {
  AbiInput,
  ArtifactPureFunction,
  DebugFrame,
  encodeInt,
  Op,
  PureFunctionFrame,
  PureFunctionReturn,
  Script,
  scriptToBytecode,
} from '@cashscript/utils';
import {
  Ast,
  FunctionCallNode,
  FunctionDefinitionNode,
  FunctionKind,
  Node,
  NullaryOpNode,
  TimeOpNode,
  UnaryOpNode,
} from '../ast/AST.js';
import AstTraversal from '../ast/AstTraversal.js';
import { GlobalFunction } from '../ast/Globals.js';
import { UnaryOperator } from '../ast/Operator.js';
import { Symbol } from '../ast/SymbolTable.js';
import type { InternalCompilerOptions } from '../compiler.js';
import { compileGlobalFunctionBody } from '../generation/generate.js';
import { collectFunctionCalls } from '../generation/inlining.js';

const PURE_UNARY_OPERATORS = new Set<UnaryOperator>([
  UnaryOperator.NOT,
  UnaryOperator.NEGATE,
  UnaryOperator.INVERT,
  UnaryOperator.SIZE,
  UnaryOperator.REVERSE,
]);

const PURE_BUILTIN_FUNCTIONS = new Set<string>([
  GlobalFunction.ABS,
  GlobalFunction.MIN,
  GlobalFunction.MAX,
  GlobalFunction.WITHIN,
  GlobalFunction.RIPEMD160,
  GlobalFunction.SHA1,
  GlobalFunction.SHA256,
  GlobalFunction.HASH160,
  GlobalFunction.HASH256,
  GlobalFunction.CHECKDATASIG,
  GlobalFunction.TO_PADDED_BYTES,
]);

interface SavedSymbolState {
  symbol: Symbol;
  functionId?: number;
  bytecode?: Script;
  inlinedFrame?: DebugFrame;
}

/**
 * Returns true if a global CashScript function (including its full transitive call closure
 * across user global functions and lowered global constants) is context-free pure — i.e.,
 * does not read transaction, input, output, locktime, or signature state.
 */
export function isContextFreePureFunction(fn: FunctionDefinitionNode): boolean {
  if (fn.kind !== FunctionKind.GLOBAL) return false;

  const closure = collectDependencyClosure(fn);
  return closure.every(isLocallyContextFreePure);
}

/**
 * Compiles every eligible context-free pure top-level global function in `ast` into a
 * self-contained executable CashVM bytecode closure (`OP_DEFINE` dependency table + target `OP_INVOKE`).
 *
 * Must be called AFTER `LowerGlobalConstantsTraversal`. Leaves `ast` and `ast.symbolTable`
 * completely untouched after returning.
 */
export function compilePureFunctions(ast: Ast, compilerOptions: InternalCompilerOptions = {}): ArtifactPureFunction[] {
  const eligibleFunctions = ast.functions.filter(
    (fn) => fn.kind === FunctionKind.GLOBAL && fn.constant === undefined && isContextFreePureFunction(fn),
  );

  if (eligibleFunctions.length === 0) return [];

  const symbolTable = ast.symbolTable;
  if (!symbolTable) {
    throw new Error('Internal error: AST symbol table is missing during pure function compilation');
  }

  const savedStates = snapshotGlobalFunctionSymbols(ast);
  const pureCompilerOptions: InternalCompilerOptions = { ...compilerOptions, disableInlining: true };

  try {
    return eligibleFunctions.map((targetFn) => compileSinglePureFunction(targetFn, ast, pureCompilerOptions));
  } finally {
    restoreGlobalFunctionSymbols(savedStates);
  }
}

function compileSinglePureFunction(
  targetFn: FunctionDefinitionNode,
  ast: Ast,
  compilerOptions: InternalCompilerOptions,
): ArtifactPureFunction {
  const symbolTable = ast.symbolTable!;
  const closure = collectDependencyClosure(targetFn);

  // Reset all user global function symbols so no stale IDs or inlined bodies leak across closures
  for (const fn of ast.functions) {
    const symbol = symbolTable.getFromThis(fn.name);
    if (symbol) {
      symbol.functionId = undefined;
      symbol.bytecode = undefined;
      symbol.inlinedFrame = undefined;
    }
  }

  // Inline lowered global constants (synthetic 0-arg literal functions) directly into callers
  // so global constants never emit redundant OP_DEFINE / OP_INVOKE frames.
  const definedClosure: FunctionDefinitionNode[] = [];
  for (const fn of closure) {
    const symbol = symbolTable.getFromThis(fn.name);
    if (!symbol) {
      throw new Error(`Internal error: missing symbol for global function '${fn.name}'`);
    }
    if (fn.constant !== undefined) {
      const compiled = compileGlobalFunctionBody(fn, compilerOptions);
      symbol.bytecode = compiled.script;
      symbol.functionId = undefined;
      symbol.inlinedFrame = undefined;
    } else {
      definedClosure.push(fn);
    }
  }

  // Pre-assign deterministic function IDs 0..K-1 before compiling any body so direct and mutual recursion work cleanly
  definedClosure.forEach((fn, id) => {
    const symbol = symbolTable.getFromThis(fn.name)!;
    symbol.setFunctionId(id);
  });

  const script: Script = [];
  const frames: PureFunctionFrame[] = [];

  definedClosure.forEach((fn, id) => {
    const compiled = compileGlobalFunctionBody(fn, compilerOptions);
    script.push(scriptToBytecode(compiled.script), encodeInt(BigInt(id)), Op.OP_DEFINE);

    if (compiled.requires.length > 0) {
      frames.push({
        id,
        name: fn.name,
        ...(fn.sourceFile ? { sourceFile: fn.sourceFile } : {}),
        requires: compiled.requires,
      });
    }
  });

  const targetId = definedClosure.length - 1;
  script.push(encodeInt(BigInt(targetId)), Op.OP_INVOKE);

  const inputs: AbiInput[] = targetFn.parameters.map((parameter) => ({
    name: parameter.name,
    type: parameter.type.toString(),
  }));

  const returns: PureFunctionReturn[] = (targetFn.returnTypes ?? []).map((returnType) => ({
    type: returnType.toString(),
  }));

  return {
    name: targetFn.name,
    inputs,
    returns,
    bytecode: binToHex(scriptToBytecode(script)),
    ...(frames.length > 0 ? { frames } : {}),
  };
}

function collectDependencyClosure(root: FunctionDefinitionNode): FunctionDefinitionNode[] {
  const visited = new Set<FunctionDefinitionNode>();
  const closure: FunctionDefinitionNode[] = [];

  const visit = (fn: FunctionDefinitionNode): void => {
    if (visited.has(fn)) return;
    visited.add(fn);

    for (const callee of directCalledFunctions(fn)) {
      visit(callee);
    }

    closure.push(fn);
  };

  visit(root);
  return closure;
}

function directCalledFunctions(fn: FunctionDefinitionNode): FunctionDefinitionNode[] {
  const callees: FunctionDefinitionNode[] = [];
  for (const call of collectFunctionCalls(fn.body)) {
    const definition = call.identifier.symbol?.definition;
    if (definition instanceof FunctionDefinitionNode && !callees.includes(definition)) {
      callees.push(definition);
    }
  }
  return callees;
}

function isLocallyContextFreePure(fn: FunctionDefinitionNode): boolean {
  const analyser = new LocalPurityAnalyser();
  analyser.visit(fn.body);
  return !analyser.isImpure;
}

class LocalPurityAnalyser extends AstTraversal {
  isImpure = false;

  visitTimeOp(node: TimeOpNode): Node {
    this.isImpure = true;
    return node;
  }

  visitNullaryOp(node: NullaryOpNode): Node {
    this.isImpure = true;
    return node;
  }

  visitUnaryOp(node: UnaryOpNode): Node {
    if (!PURE_UNARY_OPERATORS.has(node.operator)) {
      this.isImpure = true;
    }
    return super.visitUnaryOp(node);
  }

  visitFunctionCall(node: FunctionCallNode): Node {
    node = super.visitFunctionCall(node) as FunctionCallNode;

    const symbol = node.identifier.symbol;
    if (symbol?.definition instanceof FunctionDefinitionNode) return node;

    if (!PURE_BUILTIN_FUNCTIONS.has(node.identifier.name)) {
      this.isImpure = true;
    }

    return node;
  }
}

function snapshotGlobalFunctionSymbols(ast: Ast): SavedSymbolState[] {
  const symbolTable = ast.symbolTable!;
  const saved: SavedSymbolState[] = [];

  for (const fn of ast.functions) {
    const symbol = symbolTable.getFromThis(fn.name);
    if (symbol) {
      saved.push({
        symbol,
        functionId: symbol.functionId,
        bytecode: symbol.bytecode,
        inlinedFrame: symbol.inlinedFrame,
      });
    }
  }

  return saved;
}

function restoreGlobalFunctionSymbols(savedStates: SavedSymbolState[]): void {
  for (const saved of savedStates) {
    saved.symbol.functionId = saved.functionId;
    saved.symbol.bytecode = saved.bytecode;
    saved.symbol.inlinedFrame = saved.inlinedFrame;
  }
}
