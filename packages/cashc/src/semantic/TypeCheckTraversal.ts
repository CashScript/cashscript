import {
  PrimitiveType,
  explicitlyCastable,
  implicitlyCastable,
  implicitlyCastableSignature,
  arrayType,
  ArrayType,
  TupleType,
  BytesType,
  StructFieldLayout,
  StructType,
  Type,
} from '@cashscript/utils';
import {
  AssignNode,
  BranchNode,
  CastNode,
  FunctionCallNode,
  FunctionCallStatementNode,
  FunctionDefinitionNode,
  ConstantDefinitionNode,
  StructDestructuringNode,
  StructLiteralNode,
  StructFieldAccessNode,
  StructWithNode,
  LiteralNode,
  ParameterNode,
  UnaryOpNode,
  BinaryOpNode,
  IdentifierNode,
  TimeOpNode,
  VariableDefinitionNode,
  ArrayNode,
  TupleIndexOpNode,
  RequireNode,
  ReturnNode,
  Node,
  InstantiationNode,
  TupleAssignmentNode,
  NullaryOpNode,
  SliceNode,
  IntLiteralNode,
  DoWhileNode,
  WhileNode,
  ForNode,
  BlockNode,
  StatementNode,
  ExpressionNode,
} from '../ast/AST.js';
import AstTraversal from '../ast/AstTraversal.js';
import {
  InvalidParameterTypeError,
  UnequalTypeError,
  UnsupportedTypeError,
  CastTypeError,
  TypeError,
  AssignTypeError,
  ArrayElementError,
  IndexOutOfBoundsError,
  BitshiftBitcountNegativeError,
  NullDataChunkTooLargeError,
  UnusedFunctionReturnError,
  ReturnTypeError,
  InvalidStructLiteralError,
  InvalidStructOperationError,
} from '../Errors.js';
import { BinaryOperator, NullaryOperator, UnaryOperator } from '../ast/Operator.js';
import { Class, GlobalFunction } from '../ast/Globals.js';
import { Symbol, SymbolType } from '../ast/SymbolTable.js';
import { Location } from '../ast/Location.js';
import { functionReturnType, getCompileTimeByteLength, resultingTypeForBinaryOp } from '../utils.js';
import { destructuringReachesFixedSize, getIntFieldRange, needsRuntimeLengthCheck } from './LowerStructsTraversal.js';

export default class TypeCheckTraversal extends AstTraversal {
  private currentFunctionReturnTypes: Type[] = [];

  visitConstantDefinition(node: ConstantDefinitionNode): Node {
    // The constant's value has already been folded to a literal by SymbolTableTraversal
    node.value = this.visit(node.value) as LiteralNode;
    expectAssignable(node, node.value.type, node.type);
    return node;
  }

  visitVariableDefinition(node: VariableDefinitionNode): Node {
    node.expression = this.visit(node.expression);
    expectAssignable(node, node.expression.type, node.type);
    return node;
  }

  visitTupleAssignment(node: TupleAssignmentNode): Node {
    node.tuple = this.visit(node.tuple);

    // Reassigned variables use their current type, which may have been narrowed by a preceding x.length == N check
    const targetsType = new TupleType(
      node.targets.map((target) => (target.isReassignment ? target.identifier.symbol!.type : target.type!)),
    );
    if (!implicitlyCastable(node.tuple.type, targetsType)) {
      const targetNames = node.targets.map((target) => target.identifier.name).join(', ');
      const syntheticAssignment = new VariableDefinitionNode(targetsType, [], targetNames, node.tuple);
      syntheticAssignment.location = node.location;
      throw new AssignTypeError(syntheticAssignment);
    }

    return node;
  }

  visitStructDestructuring(node: StructDestructuringNode): Node {
    node.structIdentifier = this.visit(node.structIdentifier) as IdentifierNode;
    node.expression = this.visit(node.expression);

    const structType = node.structIdentifier.symbol!.type as StructType;
    if (!explicitlyCastable(node.expression.type, structType)) {
      throw new TypeError(
        node,
        node.expression.type,
        structType,
        `Cannot destructure type '${node.expression.type}' as struct '${structType.name}'`,
      );
    }

    if (
      needsRuntimeLengthCheck(node.expression.type, structType) &&
      !destructuringReachesFixedSize(structType, node.targets)
    ) {
      const message = structType.hasDynamicTail
        ? `Cannot partially destructure unbounded 'bytes' as struct '${structType.name}' (requires at least ${structType.fixedSize} bytes) without reaching the fixed prefix boundary; ` +
          `use '${structType.name}.check(...)' for a runtime length check or '${structType.name}.unsafe(...)' for an unchecked cast`
        : `Cannot destructure unbounded 'bytes' as struct '${structType.name}' (requires ${structType.fixedSize} bytes) without an explicit length policy; ` +
          `use '${structType.name}.check(...)' for a runtime length check, '${structType.name}.unsafe(...)' for an unchecked cast, or narrow the value to 'bytes${structType.fixedSize}' first`;
      throw new InvalidStructOperationError(node, message);
    }

    return node;
  }

  visitAssign(node: AssignNode): Node {
    node.identifier = this.visit(node.identifier) as IdentifierNode;
    node.expression = this.visit(node.expression);
    expectAssignable(node, node.expression.type, node.identifier.type);
    return node;
  }

  visitTimeOp(node: TimeOpNode): Node {
    node.expression = this.visit(node.expression);
    expectInt(node, node.expression.type);
    return node;
  }

  visitRequire(node: RequireNode): Node {
    node.expression = this.visit(node.expression);
    const parameters = node.expression.type ? [node.expression.type] : [];
    expectParameters(node, parameters, [PrimitiveType.BOOL]);
    return node;
  }

  visitBlock(node: BlockNode): Node {
    // Mutates the statements in place, so no need to re-assign the result.
    this.visitStatementsRecursively(node.statements ?? []);
    return node;
  }

  // Visits statements sequentially, narrowing bytes types after require(x.length == N) checks.
  // Remaining statements are visited inside applyNarrowings so the narrowed types are
  // automatically restored when recursion unwinds.
  private visitStatementsRecursively(statements: StatementNode[], index: number = 0): void {
    if (index >= statements.length) return;

    statements[index] = this.visit(statements[index]) as StatementNode;

    if (statements[index] instanceof RequireNode) {
      const narrowings = extractBytesNarrowings((statements[index] as RequireNode).expression);
      executeWithNarrowedTypes(narrowings, () => this.visitStatementsRecursively(statements, index + 1));
    } else {
      this.visitStatementsRecursively(statements, index + 1);
    }
  }

  visitBranch(node: BranchNode): Node {
    node.condition = this.visit(node.condition);

    const narrowings = extractBytesNarrowings(node.condition);
    executeWithNarrowedTypes(narrowings, () => {
      node.ifBlock = this.visit(node.ifBlock);
    });

    node.elseBlock = this.visitOptional(node.elseBlock);

    if (!implicitlyCastable(node.condition.type, PrimitiveType.BOOL)) {
      throw new TypeError(node.condition, node.condition.type, PrimitiveType.BOOL);
    }

    return node;
  }

  visitDoWhile(node: DoWhileNode): Node {
    node.condition = this.visit(node.condition);
    node.block = this.visit(node.block);

    if (!implicitlyCastable(node.condition.type, PrimitiveType.BOOL)) {
      throw new TypeError(node.condition, node.condition.type, PrimitiveType.BOOL);
    }

    return node;
  }

  visitWhile(node: WhileNode): Node {
    node.condition = this.visit(node.condition);
    node.block = this.visit(node.block);

    if (!implicitlyCastable(node.condition.type, PrimitiveType.BOOL)) {
      throw new TypeError(node.condition, node.condition.type, PrimitiveType.BOOL);
    }

    return node;
  }

  visitFor(node: ForNode): Node {
    node.init = this.visit(node.init) as AssignNode | VariableDefinitionNode;
    node.condition = this.visit(node.condition);
    node.update = this.visit(node.update) as AssignNode;
    node.block = this.visit(node.block);

    if (!implicitlyCastable(node.condition.type, PrimitiveType.BOOL)) {
      throw new TypeError(node.condition, node.condition.type, PrimitiveType.BOOL);
    }

    return node;
  }

  visitCast(node: CastNode): Node {
    node.expression = this.visit(node.expression);

    if (!explicitlyCastable(node.expression.type, node.type)) {
      throw new CastTypeError(node);
    }

    return node;
  }

  visitFunctionCallStatement(node: FunctionCallStatementNode): Node {
    node.functionCall = this.visit(node.functionCall) as FunctionCallNode;
    if (node.functionCall.type !== PrimitiveType.VOID) {
      throw new UnusedFunctionReturnError(node.functionCall);
    }
    return node;
  }

  visitFunctionDefinition(node: FunctionDefinitionNode): Node {
    this.currentFunctionReturnTypes = node.returnTypes ?? [];
    node.parameters = this.visitList(node.parameters) as ParameterNode[];
    node.body = this.visit(node.body) as BlockNode;
    return node;
  }

  visitReturn(node: ReturnNode): Node {
    node.expressions = this.visitList(node.expressions);

    // Every returned expression must be a single value: forwarding a tuple (e.g. `return pair()`
    // from another multi-return function) would otherwise slip through the wrapped comparison below.
    node.expressions.forEach((expression) => expectSingleValue(expression, expression.type));

    const actualType = functionReturnType(node.expressions.map((expression) => expression.type!));
    const expectedType = functionReturnType(this.currentFunctionReturnTypes);

    if (!implicitlyCastable(actualType, expectedType)) {
      throw new ReturnTypeError(node, actualType, expectedType);
    }

    return node;
  }

  visitFunctionCall(node: FunctionCallNode): Node {
    node.identifier = this.visit(node.identifier) as IdentifierNode;
    node.parameters = this.visitList(node.parameters);

    const { symbol, type } = node.identifier;
    if (!symbol) return node; // already checked in symbol table

    // Explicit struct cast: StructName(bytesExpr), StructName.check(bytesExpr), or StructName.unsafe(bytesExpr)
    if (symbol.symbolType === SymbolType.STRUCT) {
      const structType = symbol.type as StructType;
      if (node.isUnsafeStructCast) {
        if (node.parameters.length !== 1) {
          throw new InvalidStructOperationError(
            node,
            `Unsafe struct cast '${structType.name}.unsafe(...)' expects 1 bytes argument`,
          );
        }

        if (!implicitlyCastable(node.parameters[0].type, new BytesType())) {
          const syntheticCast = new CastNode(structType, node.parameters[0], true);
          syntheticCast.location = node.location;
          throw new CastTypeError(syntheticCast);
        }

        node.type = structType;
        return node;
      }

      if (node.isCheckedStructCast) {
        if (node.parameters.length !== 1) {
          throw new InvalidStructOperationError(
            node,
            `Checked struct cast '${structType.name}.check(...)' expects 1 bytes argument`,
          );
        }

        if (!explicitlyCastable(node.parameters[0].type, structType)) {
          const syntheticCast = new CastNode(structType, node.parameters[0], false);
          syntheticCast.location = node.location;
          throw new CastTypeError(syntheticCast);
        }

        node.type = structType;
        return node;
      }

      if (node.parameters.length !== 1) {
        throw new InvalidStructOperationError(
          node,
          `Struct cast '${structType.name}(...)' expects 1 bytes argument; use '${structType.name}({ ... })' for named field construction`,
        );
      }

      if (!explicitlyCastable(node.parameters[0].type, structType)) {
        const syntheticCast = new CastNode(structType, node.parameters[0], false);
        syntheticCast.location = node.location;
        throw new CastTypeError(syntheticCast);
      }

      if (needsRuntimeLengthCheck(node.parameters[0].type, structType)) {
        const message = structType.hasDynamicTail
          ? `Cannot cast unbounded 'bytes' to struct '${structType.name}' (requires at least ${structType.fixedSize} bytes) without an explicit length policy; ` +
            `use '${structType.name}.check(...)' for a runtime length check or '${structType.name}.unsafe(...)' for an unchecked cast`
          : `Cannot cast unbounded 'bytes' to struct '${structType.name}' (requires ${structType.fixedSize} bytes) without an explicit length policy; ` +
            `use '${structType.name}.check(...)' for a runtime length check, '${structType.name}.unsafe(...)' for an unchecked cast, or narrow the value to 'bytes${structType.fixedSize}' first`;
        throw new InvalidStructOperationError(node, message);
      }

      node.type = structType;
      return node;
    }

    if (!symbol.parameters) return node;

    const parameterTypes = node.parameters.map((p) => p.type!);
    expectParameters(node, parameterTypes, symbol.parameters);

    // Additional array length check for checkMultiSig
    if (node.identifier.name === GlobalFunction.CHECKMULTISIG) {
      const sigs = node.parameters[0] as ArrayNode;
      const pks = node.parameters[1] as ArrayNode;
      if (sigs.elements.length > pks.elements.length) {
        throw new ArrayElementError(pks);
      }
    }

    node.type = type;

    // Infer the type of the toPaddedBytes function (depends on the second parameter)
    if (node.identifier.name === GlobalFunction.TO_PADDED_BYTES) {
      node.type = inferPaddedBytesType(node);
    }

    return node;
  }

  visitStructLiteral(node: StructLiteralNode): Node {
    node.identifier = this.visit(node.identifier) as IdentifierNode;
    const structType = node.identifier.symbol!.type as StructType;

    const seenFields = new Set<string>();
    node.fields = node.fields.map((fieldInit) => {
      const expression = this.visit(fieldInit.expression) as ExpressionNode;

      if (seenFields.has(fieldInit.name)) {
        throw new InvalidStructLiteralError(
          atLocation(node, fieldInit.location),
          `Duplicate field '${fieldInit.name}' in struct literal '${structType.name}'`,
        );
      }
      seenFields.add(fieldInit.name);

      const fieldLayout = structType.getField(fieldInit.name);
      if (!fieldLayout) {
        throw new InvalidStructLiteralError(
          atLocation(node, fieldInit.location),
          `Unknown field '${fieldInit.name}' in struct literal '${structType.name}'`,
        );
      }

      if (!implicitlyCastable(expression.type, fieldLayout.type)) {
        throw new TypeError(
          expression,
          expression.type,
          fieldLayout.type,
          `Type '${expression.type}' is not assignable to field '${fieldInit.name}' of type '${fieldLayout.type}' in struct '${structType.name}'`,
        );
      }

      const rangeError = getIntFieldRangeError(expression, fieldLayout, structType);
      if (rangeError) throw new InvalidStructLiteralError(atLocation(node, fieldInit.location), rangeError);

      return { ...fieldInit, expression };
    });

    const missingFields = structType.fields.filter((field) => !seenFields.has(field.name)).map((field) => `'${field.name}'`);
    if (missingFields.length > 0) {
      throw new InvalidStructLiteralError(
        node,
        `Missing required field(s) ${missingFields.join(', ')} in struct literal '${structType.name}'`,
      );
    }

    node.type = structType;
    return node;
  }

  visitStructFieldAccess(node: StructFieldAccessNode): Node {
    node.target = this.visit(node.target) as ExpressionNode;

    if (!(node.target.type instanceof StructType)) {
      throw new InvalidStructOperationError(
        node,
        `Cannot access field '.${node.fieldName}' on non-struct type '${node.target.type}'`,
      );
    }

    const fieldLayout = node.target.type.getField(node.fieldName);
    if (!fieldLayout) {
      throw new InvalidStructOperationError(node, `Struct '${node.target.type.name}' has no field '${node.fieldName}'`);
    }

    node.type = fieldLayout.type;
    return node;
  }

  visitStructWith(node: StructWithNode): Node {
    node.target = this.visit(node.target) as ExpressionNode;

    if (!(node.target.type instanceof StructType)) {
      throw new InvalidStructOperationError(node, `Cannot call '.with()' on non-struct type '${node.target.type}'`);
    }

    const structType = node.target.type;
    if (node.updates.length === 0) {
      throw new InvalidStructOperationError(
        node,
        `Struct '.with()' update on '${structType.name}' must specify at least one field`,
      );
    }

    const seenFields = new Set<string>();
    node.updates = node.updates.map((update) => {
      const expression = this.visit(update.expression) as ExpressionNode;

      if (seenFields.has(update.name)) {
        throw new InvalidStructOperationError(
          atLocation(node, update.location),
          `Duplicate field '${update.name}' in '.with()' update on struct '${structType.name}'`,
        );
      }
      seenFields.add(update.name);

      const fieldLayout = structType.getField(update.name);
      if (!fieldLayout) {
        throw new InvalidStructOperationError(
          atLocation(node, update.location),
          `Unknown field '${update.name}' in '.with()' update on struct '${structType.name}'`,
        );
      }

      if (!implicitlyCastable(expression.type, fieldLayout.type)) {
        throw new TypeError(
          expression,
          expression.type,
          fieldLayout.type,
          `Type '${expression.type}' is not assignable to field '${update.name}' of type '${fieldLayout.type}' in struct '${structType.name}'`,
        );
      }

      const rangeError = getIntFieldRangeError(expression, fieldLayout, structType);
      if (rangeError) throw new InvalidStructOperationError(atLocation(node, update.location), rangeError);

      return { ...update, expression };
    });

    node.type = structType;
    return node;
  }

  visitInstantiation(node: InstantiationNode): Node {
    node.identifier = this.visit(node.identifier) as IdentifierNode;
    node.parameters = this.visitList(node.parameters);

    const { symbol, type } = node.identifier;
    if (!symbol || !symbol.parameters) return node; // already checked in symbol table

    const parameterTypes = node.parameters.map((p) => p.type!);
    expectParameters(node, parameterTypes, symbol.parameters);

    if (node.identifier.name === Class.LOCKING_BYTECODE_NULLDATA) {
      expectNullDataChunkSizes(node.parameters[0] as ArrayNode);
    }

    node.type = type;
    return node;
  }

  visitTupleIndexOp(node: TupleIndexOpNode): Node {
    node.tuple = this.visit(node.tuple);

    expectTuple(node, node.tuple.type);

    // Tuple indexing is only supported on .split() results. A multi-return function call leaves all
    // of its values on the stack, so it must be destructured instead (codegen has no partial binding).
    if (!(node.tuple instanceof BinaryOpNode) || node.tuple.operator !== BinaryOperator.SPLIT) {
      expectSingleValue(node.tuple, node.tuple.type);
    }

    const { elementTypes } = node.tuple.type as TupleType;
    if (node.index < 0 || node.index >= elementTypes.length) {
      throw new IndexOutOfBoundsError(node);
    }

    node.type = elementTypes[node.index];
    return node;
  }

  visitSlice(node: SliceNode): Node {
    node.element = this.visit(node.element);
    node.start = this.visit(node.start);
    node.end = this.visit(node.end);

    expectAnyOfTypes(node, node.element.type, [new BytesType(), PrimitiveType.STRING]);
    expectInt(node, node.start.type);
    expectInt(node, node.end.type);

    node.type = inferSliceType(node);
    return node;
  }

  visitBinaryOp(node: BinaryOpNode): Node {
    node.left = this.visit(node.left);
    node.right = this.visit(node.right);

    const resType = resultingTypeForBinaryOp(node.operator, node.left.type!, node.right.type!);
    if (!resType) {
      throw new UnequalTypeError(node);
    }

    switch (node.operator) {
      case BinaryOperator.PLUS: {
        expectAnyOfTypes(node, resType, [PrimitiveType.INT, PrimitiveType.STRING, new BytesType()]);
        node.type = resType instanceof StructType ? resType.underlyingType : resType;
        // Infer new bounded bytes type if both operands are bounded bytes (or fixed-size struct) types
        const leftBytes = toBytesType(node.left.type);
        const rightBytes = toBytesType(node.right.type);
        if (leftBytes?.bound !== undefined && rightBytes?.bound !== undefined) {
          node.type = new BytesType(leftBytes.bound + rightBytes.bound);
        }
        return node;
      }
      case BinaryOperator.MUL:
      case BinaryOperator.DIV:
      case BinaryOperator.MOD:
      case BinaryOperator.MINUS:
        expectInt(node, resType);
        node.type = resType;
        return node;
      case BinaryOperator.LT:
      case BinaryOperator.LE:
      case BinaryOperator.GT:
      case BinaryOperator.GE:
        expectInt(node, resType);
        node.type = PrimitiveType.BOOL;
        return node;
      case BinaryOperator.EQ:
      case BinaryOperator.NE:
        expectSingleValue(node.left, node.left.type);
        expectCompatibleBytesBounds(node, node.left.type, node.right.type);
        node.type = PrimitiveType.BOOL;
        return node;
      case BinaryOperator.AND:
      case BinaryOperator.OR:
        expectBool(node, resType);
        node.type = PrimitiveType.BOOL;
        return node;
      case BinaryOperator.BIT_AND:
      case BinaryOperator.BIT_OR:
      case BinaryOperator.BIT_XOR:
        expectSameSizeBytes(node, node.left.type, node.right.type);
        node.type = widenStructToBytes(node.left.type);
        return node;
      case BinaryOperator.SHIFT_LEFT:
      case BinaryOperator.SHIFT_RIGHT:
        expectAnyOfTypes(node, node.left.type, [new BytesType(), PrimitiveType.INT]);
        expectInt(node, node.right.type);
        if (node.right instanceof IntLiteralNode && Number(node.right.value) < 0) {
          throw new BitshiftBitcountNegativeError(node, Number(node.right.value));
        }
        node.type = widenStructToBytes(node.left.type);
        return node;
      case BinaryOperator.SPLIT:
        expectAnyOfTypes(node, node.left.type, [new BytesType(), PrimitiveType.STRING]);
        expectInt(node, node.right.type);
        node.type = inferTupleType(node);
        return node;
      default:
        return node;
    }
  }

  visitUnaryOp(node: UnaryOpNode): Node {
    node.expression = this.visit(node.expression);

    switch (node.operator) {
      case UnaryOperator.NOT:
        expectBool(node, node.expression.type);
        node.type = PrimitiveType.BOOL;
        return node;
      case UnaryOperator.NEGATE:
        expectInt(node, node.expression.type);
        node.type = PrimitiveType.INT;
        return node;
      case UnaryOperator.INVERT:
        expectBytes(node, node.expression.type);
        node.type = widenStructToBytes(node.expression.type);
        return node;
      case UnaryOperator.SIZE:
        expectAnyOfTypes(node, node.expression.type, [new BytesType(), PrimitiveType.STRING]);
        node.type = PrimitiveType.INT;
        return node;
      case UnaryOperator.REVERSE:
        expectAnyOfTypes(node, node.expression.type, [new BytesType(), PrimitiveType.STRING]);
        // Type is preserved (structs widen to their underlying bytes type)
        node.type = widenStructToBytes(node.expression.type);
        return node;
      case UnaryOperator.INPUT_VALUE:
      case UnaryOperator.INPUT_OUTPOINT_INDEX:
      case UnaryOperator.INPUT_SEQUENCE_NUMBER:
      case UnaryOperator.OUTPUT_VALUE:
      case UnaryOperator.INPUT_TOKEN_AMOUNT:
      case UnaryOperator.OUTPUT_TOKEN_AMOUNT:
        expectInt(node, node.expression.type);
        node.type = PrimitiveType.INT;
        return node;
      case UnaryOperator.INPUT_LOCKING_BYTECODE:
      case UnaryOperator.INPUT_UNLOCKING_BYTECODE:
      case UnaryOperator.OUTPUT_LOCKING_BYTECODE:
      case UnaryOperator.INPUT_NFT_COMMITMENT:
      case UnaryOperator.OUTPUT_NFT_COMMITMENT:
      case UnaryOperator.INPUT_TOKEN_CATEGORY:
      case UnaryOperator.OUTPUT_TOKEN_CATEGORY:
        expectInt(node, node.expression.type);
        node.type = new BytesType();
        return node;
      case UnaryOperator.INPUT_OUTPOINT_HASH:
        expectInt(node, node.expression.type);
        node.type = new BytesType(32);
        return node;
      default:
        return node;
    }
  }

  visitNullaryOp(node: NullaryOpNode): Node {
    switch (node.operator) {
      case NullaryOperator.INPUT_INDEX:
      case NullaryOperator.INPUT_COUNT:
      case NullaryOperator.OUTPUT_COUNT:
      case NullaryOperator.VERSION:
      case NullaryOperator.LOCKTIME:
        node.type = PrimitiveType.INT;
        return node;
      case NullaryOperator.BYTECODE:
        node.type = new BytesType();
        return node;
      default:
        return node;
    }
  }

  visitArray(node: ArrayNode): Node {
    node.elements = this.visitList(node.elements);

    const elementTypes = node.elements.map((e) => {
      if (!e.type) throw new ArrayElementError(node);
      return e.type;
    });

    const elementType = arrayType(elementTypes);

    if (!elementType) {
      throw new ArrayElementError(node);
    }

    node.type = new ArrayType(elementType);
    return node;
  }

  visitIdentifier(node: IdentifierNode): Node {
    if (!node.symbol) return node;
    node.type = node.symbol.type;
    return node;
  }
}

type ExpectedNode = BinaryOpNode | UnaryOpNode | TimeOpNode | TupleIndexOpNode | SliceNode;
function expectAnyOfTypes(node: ExpectedNode, actual?: Type, expectedTypes?: Type[]): void {
  if (!expectedTypes || expectedTypes.length === 0) return;
  if (expectedTypes.find((expected) => implicitlyCastable(actual, expected))) return;

  throw new UnsupportedTypeError(node, actual, expectedTypes[0]);
}

function expectBool(node: ExpectedNode, actual?: Type): void {
  expectAnyOfTypes(node, actual, [PrimitiveType.BOOL]);
}

function expectInt(node: ExpectedNode, actual?: Type): void {
  expectAnyOfTypes(node, actual, [PrimitiveType.INT]);
}

function expectBytes(node: ExpectedNode, actual?: Type): void {
  expectAnyOfTypes(node, actual, [new BytesType()]);
}

function toBytesType(type?: Type): BytesType | undefined {
  if (type instanceof BytesType) return type;
  if (type instanceof StructType) return type.underlyingType;
  return undefined;
}

function widenStructToBytes(type?: Type): Type | undefined {
  return type instanceof StructType ? type.underlyingType : type;
}

// Only number literals (and named constants) are checked here, other values are checked at runtime
function getIntFieldRangeError(value: ExpressionNode, field: StructFieldLayout, structType: StructType): string | undefined {
  if (field.intWidth === undefined || !(value instanceof IntLiteralNode)) return undefined;

  const { min, max } = getIntFieldRange(field);
  if (value.value >= min && value.value <= max) return undefined;

  return `Value ${value.value} does not fit in field '${field.name}' of struct '${structType.name}' (allowed range: ${min} to ${max})`;
}

function atLocation(node: Node, location: Location): Node {
  const located = Object.create(Object.getPrototypeOf(node)) as Node;
  return Object.assign(located, node, { location });
}

function expectSameSizeBytes(node: BinaryOpNode, left?: Type, right?: Type): void {
  const leftBytes = toBytesType(left);
  const rightBytes = toBytesType(right);
  if (!leftBytes || !rightBytes) {
    throw new UnsupportedTypeError(node, left, new BytesType());
  }

  if (leftBytes.bound !== rightBytes.bound) {
    throw new UnequalTypeError(node);
  }
}

// Two bounded bytes types are only comparable when their bounds match. Unbounded sides are
// allowed since they can match any size at runtime (and narrowing may refine them later).
function expectCompatibleBytesBounds(node: BinaryOpNode, left?: Type, right?: Type): void {
  const leftBytes = toBytesType(left);
  const rightBytes = toBytesType(right);
  if (!leftBytes || !rightBytes) return;
  if (leftBytes.bound === undefined || rightBytes.bound === undefined) return;
  if (leftBytes.bound !== rightBytes.bound) throw new UnequalTypeError(node);
}

function expectTuple(node: ExpectedNode, actual?: Type): void {
  if (!(actual instanceof TupleType)) {
    // We use a placeholder tuple to indicate that we're expecting *any* tuple at all
    const placeholderTuple = new TupleType([new BytesType(), new BytesType()]);
    throw new UnsupportedTypeError(node, actual, placeholderTuple);
  }
}

function expectNullDataChunkSizes(chunks: ArrayNode): void {
  chunks.elements.forEach((chunk) => {
    const byteLength = getCompileTimeByteLength(chunk);
    if (byteLength !== undefined && byteLength > 255) throw new NullDataChunkTooLargeError(chunk, byteLength);
  });
}

type AssigningNode = AssignNode | VariableDefinitionNode | ConstantDefinitionNode;
function expectAssignable(node: AssigningNode, actual?: Type, expected?: Type): void {
  if (!implicitlyCastable(actual, expected)) {
    throw new AssignTypeError(node);
  }
}

type NodeWithParameters = FunctionCallNode | RequireNode | InstantiationNode;
function expectParameters(node: NodeWithParameters, actual: Type[], expected: Type[]): void {
  if (!implicitlyCastableSignature(actual, expected)) {
    throw new InvalidParameterTypeError(node, actual, expected);
  }
}

// We only call this function for the split operator, so we assume that the node.op is SPLIT
function inferTupleType(node: BinaryOpNode): Type {
  if (node.right instanceof IntLiteralNode && Number(node.right.value) < 0) {
    throw new IndexOutOfBoundsError(node);
  }

  // string.split() -> string, string
  if (node.left.type === PrimitiveType.STRING) {
    return new TupleType([PrimitiveType.STRING, PrimitiveType.STRING]);
  }

  // If the expression is not a bytes type, then it must be a different compatible type (e.g. sig/pubkey)
  // We treat this as an unbounded bytes type for the purposes of splitting
  const expressionType = toBytesType(node.left.type) ?? new BytesType();

  // bytes.split(variable) -> bytes, bytes
  if (!(node.right instanceof IntLiteralNode)) {
    return new TupleType([new BytesType(), new BytesType()]);
  }

  const splitIndex = Number(node.right.value);

  // bytes.split(NumberLiteral) -> bytes(NumberLiteral), bytes
  if (expressionType.bound === undefined) {
    return new TupleType([new BytesType(splitIndex), new BytesType()]);
  }

  if (splitIndex > expressionType.bound) {
    throw new IndexOutOfBoundsError(node);
  }

  // bytesX.split(NumberLiteral) -> bytes(NumberLiteral), bytes(X - NumberLiteral)
  return new TupleType([new BytesType(splitIndex), new BytesType(expressionType.bound! - splitIndex)]);
}

function inferSliceType(node: SliceNode): Type {
  if (node.start instanceof IntLiteralNode && Number(node.start.value) < 0) {
    throw new IndexOutOfBoundsError(node);
  }

  if (node.end instanceof IntLiteralNode && Number(node.end.value) < 0) {
    throw new IndexOutOfBoundsError(node);
  }

  // string.slice() -> string
  if (node.element.type === PrimitiveType.STRING) {
    return PrimitiveType.STRING;
  }

  // If the expression is not a bytes type, then it must be a different compatible type (e.g. sig/pubkey)
  const expressionType = toBytesType(node.element.type) ?? new BytesType();

  if (expressionType.bound !== undefined) {
    if (node.start instanceof IntLiteralNode && Number(node.start.value) >= expressionType.bound) {
      throw new IndexOutOfBoundsError(node);
    }

    if (node.end instanceof IntLiteralNode && Number(node.end.value) > expressionType.bound) {
      throw new IndexOutOfBoundsError(node);
    }
  }

  // bytes.slice(variable, variable) -> bytes
  // bytes.slice(NumberLiteral, variable) -> bytes
  // bytes.slice(variable, NumberLiteral) -> bytes
  if (!(node.start instanceof IntLiteralNode) || !(node.end instanceof IntLiteralNode)) {
    return new BytesType();
  }

  const start = Number(node.start.value);
  const end = Number(node.end.value);

  if (start > end) {
    throw new IndexOutOfBoundsError(node);
  }

  // bytes.slice(NumberLiteral start, NumberLiteral end) -> bytes(end - start)
  return new BytesType(end - start);
}

const inferPaddedBytesType = (node: FunctionCallNode): Type => {
  if (node.parameters[1] instanceof IntLiteralNode) {
    return new BytesType(Number(node.parameters[1].value));
  }

  return new BytesType();
};

type Narrowing = { symbol: Symbol; bound: number };

// Temporarily narrows each symbol's type to BytesType(bound), calls fn, then restores.
// Recurses through the list so each narrowing is restored in reverse order as the stack unwinds.
function executeWithNarrowedTypes(narrowings: Narrowing[], fn: () => void): void {
  if (narrowings.length === 0) return fn();

  const [{ symbol, bound }, ...rest] = narrowings;
  const originalType = symbol.type;
  symbol.type = new BytesType(bound);
  executeWithNarrowedTypes(rest, fn);
  symbol.type = originalType;
}

// Extracts type narrowings from expressions like x.length == 20, including through && chains.
function extractBytesNarrowings(expr: ExpressionNode): Narrowing[] {
  if (!(expr instanceof BinaryOpNode)) return [];

  // Both sides of && must be true, so all narrowings apply
  if (expr.operator === BinaryOperator.AND) {
    return [...extractBytesNarrowings(expr.left), ...extractBytesNarrowings(expr.right)];
  }

  const narrowing = extractSingleBytesNarrowing(expr);
  return narrowing ? [narrowing] : [];
}

// Matches x.length == N or N == x.length where x is an unbounded bytes variable.
function extractSingleBytesNarrowing(expr: BinaryOpNode): Narrowing | undefined {
  if (expr.operator !== BinaryOperator.EQ) return undefined;

  const match = matchSizeLiteral(expr);
  if (!match) return undefined;

  const { sizeNode, literalNode } = match;
  if (!(sizeNode.expression instanceof IdentifierNode)) return undefined;

  const { symbol } = sizeNode.expression;
  if (!symbol || !(symbol.type instanceof BytesType) || symbol.type.bound !== undefined) return undefined;

  const bound = Number(literalNode.value);
  if (bound <= 0) return undefined;

  return { symbol, bound };
}

// Matches expr.length <op> N or N <op> expr.length, returning the SIZE node and int literal.
function matchSizeLiteral(expr: BinaryOpNode): { sizeNode: UnaryOpNode; literalNode: IntLiteralNode } | undefined {
  if (isSizeOp(expr.left) && expr.right instanceof IntLiteralNode) {
    return { sizeNode: expr.left, literalNode: expr.right };
  }

  if (isSizeOp(expr.right) && expr.left instanceof IntLiteralNode) {
    return { sizeNode: expr.right, literalNode: expr.left };
  }

  return undefined;
}

const isSizeOp = (node: ExpressionNode): node is UnaryOpNode =>
  node instanceof UnaryOpNode && node.operator === UnaryOperator.SIZE;

function expectSingleValue(node: Node, type?: Type): void {
  if (type instanceof TupleType) {
    throw new TypeError(node, type, undefined, `Found tuple '${type}' where a single value was expected`);
  }
}
