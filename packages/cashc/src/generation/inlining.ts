import { encodeInt, Op, OptimiseBytecodeResult, Script, scriptToBytecode } from '@cashscript/utils';
import { FunctionCallNode, FunctionDefinitionNode, Node } from '../ast/AST.js';
import AstTraversal from '../ast/AstTraversal.js';
import { Symbol } from '../ast/SymbolTable.js';
import type { InternalCompilerOptions } from '../compiler.js';

export const shouldInline = (
  symbol: Symbol,
  optimisedResult: OptimiseBytecodeResult,
  reachableCalls: FunctionCallNode[],
  nextFunctionId: number,
  compilerOptions: InternalCompilerOptions,
): boolean => {
  if (compilerOptions.disableInlining) return false;
  if (symbol.functionId !== undefined) return false;

  const callCount = reachableCalls.filter((call) => call.identifier.symbol === symbol).length;
  return isWorthInlining(nextFunctionId, optimisedResult.script, callCount);
};

function isWorthInlining(candidateFunctionId: number, bodyScript: Script, callCount: number): boolean {
  const bodyBytecode = scriptToBytecode(bodyScript);
  const functionId = encodeInt(BigInt(candidateFunctionId));

  const defineBytes = scriptToBytecode([bodyBytecode, functionId, Op.OP_DEFINE]).length;
  const invokeBytes = scriptToBytecode([functionId, Op.OP_INVOKE]).length;

  const bytesWhenDefined = defineBytes + callCount * invokeBytes;
  const bytesWhenInlined = callCount * bodyBytecode.length;

  return bytesWhenInlined <= bytesWhenDefined;
}

class FunctionCallCollector extends AstTraversal {
  functionCalls: FunctionCallNode[] = [];

  visitFunctionCall(node: FunctionCallNode): Node {
    this.functionCalls.push(node);
    node.parameters = this.visitList(node.parameters);
    return node;
  }
}

export function collectFunctionCalls(node: Node): FunctionCallNode[] {
  const collector = new FunctionCallCollector();
  collector.visit(node);
  return collector.functionCalls;
}

export function isRecursive(func: FunctionDefinitionNode): boolean {
  return transitiveCalledFunctions(func).includes(func);
}

function transitiveCalledFunctions(func: FunctionDefinitionNode): FunctionDefinitionNode[] {
  const callees: FunctionDefinitionNode[] = [];

  const visit = (current: FunctionDefinitionNode): void =>
    calledFunctions(current).forEach((callee) => {
      if (callees.includes(callee)) return;
      callees.push(callee);
      visit(callee);
    });

  visit(func);
  return callees;
}

function calledFunctions(func: FunctionDefinitionNode): FunctionDefinitionNode[] {
  return collectFunctionCalls(func.body)
    .map((call) => call.identifier.symbol?.definition)
    .filter((definition): definition is FunctionDefinitionNode => definition instanceof FunctionDefinitionNode)
    .filter((definition, index, definitions) => definitions.indexOf(definition) === index);
}
