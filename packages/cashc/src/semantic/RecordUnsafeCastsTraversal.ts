import { BytesType, StructType } from '@cashscript/utils';
import { AstProofObligation, CastNode, FunctionDefinitionNode, Node } from '../ast/AST.js';
import AstTraversal from '../ast/AstTraversal.js';

// An unsafe cast to a fixed length (e.g. `unsafe_bytes4(x)`) is not checked at runtime. If the length is not certain, we
// record it as a proof obligation, so that verifiers know what still has to be proven. This does not affect the bytecode.
// (Unsafe casts to a struct are recorded when structs are lowered.)
export default class RecordUnsafeCastsTraversal extends AstTraversal {
  private currentSourceFile?: string;

  visitFunctionDefinition(node: FunctionDefinitionNode): Node {
    this.currentSourceFile = node.sourceFile;
    return super.visitFunctionDefinition(node);
  }

  visitCast(node: CastNode): Node {
    node.expression = this.visit(node.expression);

    const { type } = node;
    if (node.isUnsafe && type instanceof BytesType && type.bound !== undefined && !hasLength(node.expression, type.bound)) {
      const requirement = { type: type.toString(), kind: 'exactLength', bytes: type.bound } as const;
      node.proofObligation = createProofObligation(node, requirement, this.currentSourceFile);
    }

    return node;
  }
}

export function createProofObligation(
  node: Node,
  requirement: Pick<AstProofObligation, 'type' | 'kind' | 'bytes'>,
  sourceFile?: string,
): AstProofObligation {
  const { line, column } = node.location!.start;
  return { ...requirement, ...(sourceFile ? { sourceFile } : {}), line, column };
}

function hasLength({ type }: CastNode['expression'], length: number): boolean {
  if (type instanceof StructType) return !type.hasDynamicTail && type.fixedSize === length;
  return type instanceof BytesType && type.bound === length;
}
