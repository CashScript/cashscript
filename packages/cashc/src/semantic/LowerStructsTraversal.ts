import {
  ArrayType,
  BytesType,
  encodeInt,
  encodeIntAsFixedBytes,
  Op,
  PrimitiveType,
  scriptToBytecode,
  StructFieldLayout,
  StructType,
  TupleType,
  Type,
} from '@cashscript/utils';
import {
  ArrayNode,
  AssignNode,
  BinaryOpNode,
  BlockNode,
  BoolLiteralNode,
  CastNode,
  ConsoleStatementNode,
  ContractNode,
  DoWhileNode,
  ExpressionNode,
  ForNode,
  FunctionCallNode,
  FunctionDefinitionNode,
  FunctionKind,
  HexLiteralNode,
  IdentifierNode,
  InstantiationNode,
  IntLiteralNode,
  LiteralNode,
  Node,
  NullaryOpNode,
  ParameterNode,
  RequireNode,
  SliceNode,
  SourceFileNode,
  StatementNode,
  StringLiteralNode,
  StructDestructuringNode,
  StructDestructuringTarget,
  StructFieldAccessNode,
  StructLiteralNode,
  StructWithNode,
  TupleAssignmentNode,
  TupleAssignmentTarget,
  TupleIndexOpNode,
  UnaryOpNode,
  VariableDefinitionNode,
  WhileNode,
} from '../ast/AST.js';
import AstTraversal from '../ast/AstTraversal.js';
import { createProofObligation } from './RecordUnsafeCastsTraversal.js';
import { Class, GLOBAL_SYMBOL_TABLE, GlobalFunction, Modifier } from '../ast/Globals.js';
import { Location } from '../ast/Location.js';
import { BinaryOperator, UnaryOperator } from '../ast/Operator.js';
import { ReferenceKind, Symbol, SymbolType } from '../ast/SymbolTable.js';
import { InvalidStructOperationError } from '../Errors.js';

interface Segment {
  kind: 'replace' | 'unchanged';
  expression?: ExpressionNode;
  startIndex?: number;
  endIndex?: number;
}

// Lowers all packed struct types, literals, field accesses, `.with()` updates, casts, and
// destructuring statements into standard CashScript bytes operations (OP_CAT, OP_SPLIT, slice)
// while preserving original source locations, runtime length safety, and optimal stack-rolling order.
export class LowerStructsTraversal extends AstTraversal {
  private tempCounter = 0;
  private pendingStatements: StatementNode[] = [];
  private canHoistStatements = false;
  private currentSourceFile?: string;

  constructor(private enforceFunctionParameterTypes: boolean = true) {
    super();
  }

  visitSourceFile(node: SourceFileNode): Node {
    if (node.structs.length === 0) return node;

    node.functions.forEach((func) => {
      func.parameters.forEach((parameter) => {
        if (parameter.type instanceof StructType) {
          parameter.structName = parameter.type.name;
        }
        parameter.type = lowerType(parameter.type);
      });
      if (func.returnTypes) {
        func.returnTypes = func.returnTypes.map(lowerType);
      }

      const funcSymbol = node.symbolTable?.getFromThis(func.name);
      if (funcSymbol) {
        funcSymbol.type = lowerType(funcSymbol.type);
        if (funcSymbol.parameters) {
          funcSymbol.parameters = funcSymbol.parameters.map(lowerType);
        }
      }
    });

    node.functions = this.visitList(node.functions) as FunctionDefinitionNode[];
    node.contract = this.visitOptional(node.contract) as ContractNode | undefined;

    // Recompute final-use opRolls across all functions since lowering can clone identifiers
    // (e.g. `.with()` reading prefix + suffix) or introduce synthetic split temporaries.
    node.accept(new RecomputeOpRollsTraversal());

    return node;
  }

  visitFunctionDefinition(node: FunctionDefinitionNode): Node {
    this.currentSourceFile = node.sourceFile;
    const paramLengthGuards: StatementNode[] = [];

    if (node.kind === FunctionKind.CONTRACT && this.enforceFunctionParameterTypes) {
      node.parameters.forEach((parameter) => {
        if (
          !parameter.symbol!.isUnused() &&
          parameter.type instanceof StructType &&
          parameter.type.hasDynamicTail &&
          parameter.type.fixedSize > 0
        ) {
          const structType = parameter.type;
          const paramRef = new IdentifierNode(parameter.name);
          paramRef.location = parameter.location;
          paramRef.symbol = parameter.symbol;
          paramRef.type = structType.underlyingType;
          parameter.symbol!.references.push({ kind: ReferenceKind.READ, node: paramRef });
          paramLengthGuards.push(createLengthRequire(paramRef, structType, parameter.location));
        }
      });
    }

    node.parameters = this.visitList(node.parameters) as ParameterNode[];
    node.body = this.visit(node.body) as BlockNode;

    if (paramLengthGuards.length > 0) {
      node.body.statements = [...paramLengthGuards, ...(node.body.statements ?? [])];
    }

    return node;
  }

  visitParameter(node: ParameterNode): Node {
    if (node.type instanceof StructType) {
      node.structName = node.type.name;
    }
    node.type = lowerType(node.type);
    if (node.symbol) {
      node.symbol.type = lowerType(node.symbol.type);
    }
    return node;
  }

  visitVariableDefinition(node: VariableDefinitionNode): Node {
    node.type = lowerType(node.type);
    if (node.symbol) {
      node.symbol.type = lowerType(node.symbol.type);
    }
    node.expression = this.visit(node.expression) as ExpressionNode;
    return node;
  }

  visitTupleAssignment(node: TupleAssignmentNode): Node {
    node.targets.forEach((target) => {
      if (target.type) target.type = lowerType(target.type);
      if (target.identifier.symbol) {
        target.identifier.symbol.type = lowerType(target.identifier.symbol.type);
      }
    });
    node.tuple = this.visit(node.tuple) as ExpressionNode;
    return node;
  }

  visitBlock(node: BlockNode): Node {
    const outerPending = this.pendingStatements;
    const outerCanHoist = this.canHoistStatements;

    const loweredStatements: StatementNode[] = [];
    for (const statement of node.statements ?? []) {
      this.pendingStatements = [];
      this.canHoistStatements = true;

      if (statement instanceof StructDestructuringNode) {
        const destructured = this.lowerStructDestructuring(statement);
        loweredStatements.push(...this.pendingStatements, ...destructured);
      } else {
        const lowered = this.visit(statement) as StatementNode;
        loweredStatements.push(...this.pendingStatements, lowered);
      }
    }

    this.pendingStatements = outerPending;
    this.canHoistStatements = outerCanHoist;
    node.statements = loweredStatements;
    return node;
  }

  visitWhile(node: WhileNode): Node {
    node.condition = this.visitWithoutHoisting(node.condition);
    node.block = this.visit(node.block) as BlockNode;
    return node;
  }

  visitDoWhile(node: DoWhileNode): Node {
    node.block = this.visit(node.block) as BlockNode;
    node.condition = this.visitWithoutHoisting(node.condition);
    return node;
  }

  visitFor(node: ForNode): Node {
    // `init` executes once before the loop, so hoisting into the enclosing block is sound;
    // `condition` and `update` execute every iteration, so hoisting out of them is disallowed.
    node.init = this.visit(node.init) as VariableDefinitionNode | AssignNode;
    node.condition = this.visitWithoutHoisting(node.condition);
    node.update = this.visitWithoutHoisting(node.update) as AssignNode;
    node.block = this.visit(node.block) as BlockNode;
    return node;
  }

  visitCast(node: CastNode): Node {
    node.type = lowerType(node.type);
    node.expression = this.visit(node.expression) as ExpressionNode;
    return node;
  }

  visitUnaryOp(node: UnaryOpNode): Node {
    node.expression = this.visit(node.expression) as ExpressionNode;
    if (node.type) node.type = lowerType(node.type);
    return node;
  }

  visitBinaryOp(node: BinaryOpNode): Node {
    node.left = this.visit(node.left) as ExpressionNode;
    node.right = this.visit(node.right) as ExpressionNode;
    if (node.type) node.type = lowerType(node.type);
    return node;
  }

  visitArray(node: ArrayNode): Node {
    node.elements = this.visitList(node.elements) as ExpressionNode[];
    if (node.type) node.type = lowerType(node.type);
    return node;
  }

  visitSlice(node: SliceNode): Node {
    node.element = this.visit(node.element) as ExpressionNode;
    node.start = this.visit(node.start) as ExpressionNode;
    node.end = this.visit(node.end) as ExpressionNode;
    if (node.type) node.type = lowerType(node.type);
    return node;
  }

  visitTupleIndexOp(node: TupleIndexOpNode): Node {
    node.tuple = this.visit(node.tuple) as ExpressionNode;
    if (node.type) node.type = lowerType(node.type);
    return node;
  }

  visitInstantiation(node: InstantiationNode): Node {
    node.identifier = this.visit(node.identifier) as IdentifierNode;
    node.parameters = this.visitList(node.parameters) as ExpressionNode[];
    if (node.type) node.type = lowerType(node.type);
    return node;
  }

  visitFunctionCall(node: FunctionCallNode): Node {
    // Explicit struct cast `StructName(bytesExpr)`, `StructName.check(bytesExpr)`, or `StructName.unsafe(bytesExpr)`:
    // - Bare `StructName(expr)` is only allowed for statically sized inputs (or `fixedSize === 0`) and emits 0 check opcodes.
    // - `StructName.check(expr)` emits a runtime length guard (`== fixedSize` or `>= fixedSize`) for unbounded `bytes`
    //   and is a 0-op pass-through when the static type already proves length.
    // - `StructName.unsafe(expr)` emits zero extra opcodes (no runtime length guard), and records a proof obligation
    //   if the length is not certain.
    if (node.identifier.symbol?.symbolType === SymbolType.STRUCT) {
      const structType = node.identifier.symbol.type as StructType;
      const rawArgType = node.parameters[0].type;
      let loweredArg = this.visit(node.parameters[0]) as ExpressionNode;

      if (node.isCheckedStructCast && needsRuntimeLengthCheck(rawArgType, structType)) {
        if (!this.canHoistStatements) {
          throw new InvalidStructOperationError(
            node,
            `Cannot perform runtime-checked cast '${structType.name}.check(...)' inside a loop header; ` +
              'narrow the bytes length first or bind it in a variable',
          );
        }

        loweredArg = this.hoistCheck(loweredArg, structType.underlyingType, node.location, (target) =>
          createLengthRequire(target, structType, node.location),
        );
      }

      const wrapped = wrapAsBytes(loweredArg, structType.underlyingType, node.location);
      if (node.isUnsafeStructCast && needsProofObligation(rawArgType, structType)) {
        const cast = new CastNode(structType.underlyingType, wrapped, true);
        cast.location = node.location;
        const kind = structType.hasDynamicTail ? 'minLength' : 'exactLength';
        cast.proofObligation = createProofObligation(
          node,
          { type: structType.name, kind, bytes: structType.fixedSize },
          this.currentSourceFile,
        );
        return cast;
      }

      return wrapped;
    }

    node.identifier = this.visit(node.identifier) as IdentifierNode;
    node.parameters = this.visitList(node.parameters) as ExpressionNode[];
    if (node.type) node.type = lowerType(node.type);
    return node;
  }

  visitIdentifier(node: IdentifierNode): Node {
    if (node.type) node.type = lowerType(node.type);
    return node;
  }

  visitStructLiteral(node: StructLiteralNode): Node {
    const structType = node.identifier.symbol!.type as StructType;
    const initMap = new Map<string, { expression: ExpressionNode; location: Location }>();

    for (const fieldInit of node.fields) {
      initMap.set(fieldInit.name, {
        expression: this.lowerFieldValue(fieldInit.expression, structType.getField(fieldInit.name)!, structType, node),
        location: fieldInit.location,
      });
    }

    const orderedExpressions = structType.fields.map((field) => {
      const init = initMap.get(field.name)!;
      return field.intWidth !== undefined
        ? this.lowerIntFieldWrite(init.expression, field, init.location, node)
        : init.expression;
    });
    return concatenateExpressions(orderedExpressions, node.location, structType.underlyingType);
  }

  visitStructFieldAccess(node: StructFieldAccessNode): Node {
    const structType = node.target.type as StructType;
    const fieldIndex = structType.fields.findIndex((field) => field.name === node.fieldName);
    const field = structType.fields[fieldIndex];
    const loweredTarget = this.visit(node.target) as ExpressionNode;

    const extracted = extractFieldExpression(loweredTarget, structType, fieldIndex, field, node.location);
    return field.intWidth !== undefined ? createBytesToIntFieldRead(extracted, field, node.location) : extracted;
  }

  visitStructWith(node: StructWithNode): Node {
    const structType = node.target.type as StructType;
    const loweredTarget = this.visit(node.target) as ExpressionNode;

    const updatesByIndex = new Map<number, ExpressionNode>();
    for (const update of node.updates) {
      const fieldIndex = structType.fields.findIndex((field) => field.name === update.name);
      const field = structType.fields[fieldIndex];
      const visitedExpr = this.lowerFieldValue(update.expression, field, structType, node);
      updatesByIndex.set(
        fieldIndex,
        field.intWidth !== undefined ? this.lowerIntFieldWrite(visitedExpr, field, update.location, node) : visitedExpr,
      );
    }

    const segments = buildWithSegments(structType, updatesByIndex);
    const unchangedCount = segments.filter((segment) => segment.kind === 'unchanged').length;

    // When all fields are replaced, still evaluate & drop any potentially side-effecting receiver
    // (e.g. a helper function call containing `require(...)`) so checks cannot be silently lost.
    if (unchangedCount === 0 && !isPureExpression(loweredTarget)) {
      if (!this.canHoistStatements) {
        throw new InvalidStructOperationError(
          node,
          "Cannot discard potentially side-effecting receiver of '.with()' inside a loop header; " +
            'bind the receiver to a variable first',
        );
      }
      const discardSymbol = this.createTempSymbol(structType.underlyingType, loweredTarget, node.location);
      this.pendingStatements.push(createTempVarDef(discardSymbol, loweredTarget, node.location));
    }

    if (!this.canHoistStatements && unchangedCount > 1 && !isPureExpression(loweredTarget)) {
      throw new InvalidStructOperationError(
        node,
        "Cannot evaluate potentially side-effecting receiver of '.with()' multiple times inside a loop header; " +
          'bind the receiver to a variable first',
      );
    }

    let reusableTarget: ExpressionNode = loweredTarget;
    if (unchangedCount > 1 && !isVariable(loweredTarget) && this.canHoistStatements) {
      const tempSymbol = this.hoistTemp(loweredTarget, structType.underlyingType, node.location);
      reusableTarget = createTempRef(tempSymbol, node.location);
    }

    let unchangedSeen = 0;
    const parts: ExpressionNode[] = segments.map((segment) => {
      if (segment.kind === 'replace') return segment.expression!;

      const targetInstance = unchangedSeen === 0 ? reusableTarget : cloneExpression(reusableTarget);
      unchangedSeen += 1;
      return extractSpanExpression(targetInstance, structType, segment.startIndex!, segment.endIndex!, node.location);
    });

    return concatenateExpressions(parts, node.location, structType.underlyingType);
  }

  // Struct fields are read back by offset, so every value written to a field must have the exact size of that field.
  // The length of `pubkey`, `sig` and `datasig` values is not guaranteed by their type, so it is checked at runtime.
  private lowerFieldValue(
    value: ExpressionNode,
    field: StructFieldLayout,
    structType: StructType,
    node: StructLiteralNode | StructWithNode,
  ): ExpressionNode {
    // Lowering can change the value in place, so this has to be determined first
    const needsLengthCheck = isKeyOrSignatureType(field.type) && !hasGuaranteedLength(value, field.size!);
    const loweredValue = this.visit(value) as ExpressionNode;
    if (!needsLengthCheck) return loweredValue;

    if (!this.canHoistStatements) {
      throw new InvalidStructOperationError(
        node,
        `Cannot check the length of field '${field.name}' of struct '${structType.name}' inside a loop header; ` +
          'move it into the loop body or bind it in a variable first',
      );
    }

    const message = `Field '${field.name}' of struct '${structType.name}' requires exactly ${field.size} bytes`;
    return this.hoistCheck(loweredValue, field.type, node.location, (target) =>
      createSizeRequire(target, BinaryOperator.EQ, field.size!, message, node.location),
    );
  }

  // Adds a check on the expression before the current statement, and returns an expression that can be used after it
  private hoistCheck(
    expression: ExpressionNode,
    type: Type,
    location: Location,
    createCheck: (target: ExpressionNode) => StatementNode,
  ): ExpressionNode {
    if (expression instanceof IdentifierNode) {
      this.pendingStatements.push(createCheck(cloneExpression(expression)));
      return expression;
    }

    const tempSymbol = this.hoistTemp(expression, type, location);
    this.pendingStatements.push(createCheck(createTempRef(tempSymbol, location)));
    return createTempRef(tempSymbol, location);
  }

  // Lowers `StructName { f1, f2, ... } = expr;` into a minimal sequential OP_SPLIT chain that
  // stops at the rightmost destructured field and fuses the final split when extracting the last two
  // adjacent fields. TypeCheckTraversal guarantees no hidden `OP_SIZE` guard is ever needed here:
  // `expr` is either statically sized, an explicit `StructName.check(...)` / `StructName.unsafe(...)`,
  // or a dynamic-tail struct whose OP_SPLIT chain reaches `fixedSize`.
  private lowerStructDestructuring(node: StructDestructuringNode): StatementNode[] {
    const structType = node.structIdentifier.symbol!.type as StructType;
    const targets = getTargetsToRead(node, structType);
    const loweredExpr = this.visit(node.expression) as ExpressionNode;

    const selected = targets
      .map((target) => {
        if (target.type) target.type = lowerType(target.type);
        if (target.identifier.symbol) {
          target.identifier.symbol.type = lowerType(target.identifier.symbol.type);
        }
        const fieldIndex = structType.fields.findIndex((field) => field.name === target.fieldName);
        const layout = structType.fields[fieldIndex];
        return { target, fieldIndex, layout };
      })
      .sort((a, b) => a.fieldIndex - b.fieldIndex);

    const lastStructFieldIndex = structType.fields.length - 1;
    const statements: StatementNode[] = [];

    let cursor = 0;
    let currentExpr = loweredExpr;

    for (let i = 0; i < selected.length; i += 1) {
      const { target, fieldIndex, layout } = selected[i];
      const isLastSelected = i === selected.length - 1;
      const isLastInStruct = fieldIndex === lastStructFieldIndex;
      const gap = layout.offset - cursor;
      const rawFieldType = rawFieldBytesType(layout);

      if (isLastSelected) {
        const rawExpr = extractRelativeField(currentExpr, gap, layout.size, isLastInStruct, node.location, rawFieldType);
        const valueExpr =
          layout.intWidth !== undefined ? createBytesToIntFieldRead(rawExpr, layout, target.location) : rawExpr;
        statements.push(createBindingVarDef(target, valueExpr, node.location));
        break;
      }

      // Skip any unreferenced leading/middle fields before `target`
      if (gap > 0) {
        const skippedExpr = createSplitIndex(currentExpr, gap, 1, node.location, new BytesType());
        const skipSymbol = this.createTempSymbol(new BytesType(), skippedExpr, node.location);
        statements.push(createTempVarDef(skipSymbol, skippedExpr, node.location));
        cursor = layout.offset;
        currentExpr = createTempRef(skipSymbol, node.location);
      }

      const next = selected[i + 1];
      const canFuseFinalPair =
        i + 1 === selected.length - 1 &&
        next.fieldIndex === lastStructFieldIndex &&
        next.layout.offset === layout.offset + layout.size!;

      const secondRawType = canFuseFinalPair ? rawFieldBytesType(next.layout) : new BytesType();
      const splitExpr = createSplit(currentExpr, layout.size!, node.location, rawFieldType, secondRawType);

      if (canFuseFinalPair) {
        const firstIntTemp =
          layout.intWidth !== undefined ? this.createTempSymbol(rawFieldType, splitExpr, target.location) : undefined;
        const secondIntTemp =
          next.layout.intWidth !== undefined
            ? this.createTempSymbol(secondRawType, splitExpr, next.target.location)
            : undefined;

        const tupleTargets: TupleAssignmentTarget[] = [
          firstIntTemp ? createTempTupleTarget(firstIntTemp, target.location) : toTupleTarget(target),
          secondIntTemp ? createTempTupleTarget(secondIntTemp, next.target.location) : toTupleTarget(next.target),
        ];
        const tupleAssign = new TupleAssignmentNode(tupleTargets, splitExpr);
        tupleAssign.location = node.location;
        statements.push(tupleAssign);

        // Convert the second (top-of-stack) int field before the first to avoid an extra OP_SWAP
        if (secondIntTemp) {
          const castExpr = createBytesToIntFieldRead(
            createTempRef(secondIntTemp, next.target.location),
            next.layout,
            next.target.location,
          );
          statements.push(createBindingVarDef(next.target, castExpr, next.target.location));
        }
        if (firstIntTemp) {
          const castExpr = createBytesToIntFieldRead(createTempRef(firstIntTemp, target.location), layout, target.location);
          statements.push(createBindingVarDef(target, castExpr, target.location));
        }

        i += 1;
      } else {
        const firstIntTemp =
          layout.intWidth !== undefined ? this.createTempSymbol(rawFieldType, splitExpr, target.location) : undefined;
        const restSymbol = this.createTempSymbol(new BytesType(), splitExpr, node.location);

        const tupleTargets: TupleAssignmentTarget[] = [
          firstIntTemp ? createTempTupleTarget(firstIntTemp, target.location) : toTupleTarget(target),
          createTempTupleTarget(restSymbol, node.location),
        ];
        const tupleAssign = new TupleAssignmentNode(tupleTargets, splitExpr);
        tupleAssign.location = node.location;
        statements.push(tupleAssign);

        if (firstIntTemp) {
          const castExpr = createBytesToIntFieldRead(createTempRef(firstIntTemp, target.location), layout, target.location);
          statements.push(createBindingVarDef(target, castExpr, target.location));
        }

        cursor = layout.offset + layout.size!;
        currentExpr = createTempRef(restSymbol, node.location);
      }
    }

    return statements;
  }

  private lowerIntFieldWrite(
    expression: ExpressionNode,
    field: StructFieldLayout,
    location: Location,
    ownerNode: Node,
  ): ExpressionNode {
    const width = field.intWidth!;
    // The type checker already made sure that number literals fit in the field
    if (expression instanceof IntLiteralNode) return createIntFieldLiteral(expression, width, location);

    if (!isUnsignedIntField(field)) {
      return createToPaddedBytes(expression, width, location);
    }

    // Unsigned uintN encoding: `toPaddedBytes(val, N + 1)` encodes `val` in N + 1 bytes little-endian
    // sign-magnitude. Splitting at N yields `(lo, hi)` where `hi == 0x00` iff `0 <= val < 2^(8N)`
    // (negative values have sign bit 0x80 in `hi`; values >= 2^(8N) have non-zero `hi` or overflow OP_NUM2BIN).
    if (!this.canHoistStatements) {
      throw new InvalidStructOperationError(
        ownerNode,
        `Cannot construct or update unsigned integer field '${field.name}' (uint${width * 8}) inside a loop header; ` +
          'bind the struct value to a variable first',
      );
    }

    const padded = createToPaddedBytes(expression, width + 1, location);
    const splitExpr = createSplit(padded, width, location, new BytesType(width), new BytesType(1));
    const loSymbol = this.createTempSymbol(new BytesType(width), splitExpr, location);
    const hiSymbol = this.createTempSymbol(new BytesType(1), splitExpr, location);
    const tupleAssign = new TupleAssignmentNode(
      [createTempTupleTarget(loSymbol, location), createTempTupleTarget(hiSymbol, location)],
      splitExpr,
    );
    tupleAssign.location = location;
    this.pendingStatements.push(tupleAssign);

    const zeroByte = new HexLiteralNode(Uint8Array.of(0x00));
    zeroByte.location = location;
    zeroByte.type = new BytesType(1);
    const cond = new BinaryOpNode(createTempRef(hiSymbol, location), BinaryOperator.EQ, zeroByte);
    cond.location = location;
    cond.type = PrimitiveType.BOOL;
    const req = new RequireNode(cond, `Field '${field.name}' out of range for uint${width * 8}`);
    req.location = location;
    this.pendingStatements.push(req);

    return createTempRef(loSymbol, location);
  }

  private visitWithoutHoisting<T extends Node>(node: T): T {
    const previous = this.canHoistStatements;
    this.canHoistStatements = false;
    try {
      return this.visit(node) as T;
    } finally {
      this.canHoistStatements = previous;
    }
  }

  private hoistTemp(expression: ExpressionNode, type: Type, location: Location): Symbol {
    const symbol = this.createTempSymbol(type, expression, location);
    this.pendingStatements.push(createTempVarDef(symbol, expression, location));
    return symbol;
  }

  private createTempSymbol(type: Type, expression: ExpressionNode, location: Location): Symbol {
    const name = `($struct_${this.tempCounter})`;
    this.tempCounter += 1;
    const definition = new VariableDefinitionNode(type, [], name, expression);
    definition.location = location;
    const symbol = Symbol.variable(definition);
    definition.symbol = symbol;
    return symbol;
  }
}

class RecomputeOpRollsTraversal extends AstTraversal {
  private currentFunction!: FunctionDefinitionNode;

  visitFunctionDefinition(node: FunctionDefinitionNode): Node {
    this.currentFunction = node;
    node.opRolls = new Map();
    node.body = this.visit(node.body) as BlockNode;
    return node;
  }

  visitAssign(node: AssignNode): Node {
    this.currentFunction.opRolls.set(node.identifier.name, node.identifier);
    node.expression = this.visit(node.expression) as ExpressionNode;
    return node;
  }

  visitTupleAssignment(node: TupleAssignmentNode): Node {
    node.targets
      .filter((target) => target.isReassignment)
      .forEach((target) => {
        this.currentFunction.opRolls.set(target.identifier.name, target.identifier);
      });
    node.tuple = this.visit(node.tuple) as ExpressionNode;
    return node;
  }

  visitSlice(node: SliceNode): Node {
    node.element = this.visit(node.element) as ExpressionNode;
    node.end = this.visit(node.end) as ExpressionNode;
    node.start = this.visit(node.start) as ExpressionNode;
    return node;
  }

  visitConsoleStatement(node: ConsoleStatementNode): Node {
    return node;
  }

  visitFunctionCall(node: FunctionCallNode): Node {
    node.parameters = this.visitList(node.parameters) as ExpressionNode[];
    return node;
  }

  visitInstantiation(node: InstantiationNode): Node {
    node.parameters = this.visitList(node.parameters) as ExpressionNode[];
    return node;
  }

  visitIdentifier(node: IdentifierNode): Node {
    if (node.symbol?.symbolType === SymbolType.VARIABLE) {
      this.currentFunction.opRolls.set(node.name, node);
    }
    return node;
  }
}

function lowerType(type: Type): Type {
  if (type instanceof StructType) return type.underlyingType;
  if (type instanceof TupleType) return new TupleType(type.elementTypes.map(lowerType));
  if (type instanceof ArrayType) return new ArrayType(lowerType(type.elementType), type.bound);
  return type;
}

export function needsRuntimeLengthCheck(rawType: Type | undefined, structType: StructType): boolean {
  return rawType instanceof BytesType && rawType.bound === undefined && structType.fixedSize > 0;
}

// When destructuring a dynamic-tail struct whose emitted OP_SPLIT chain reaches `fixedSize`
// (i.e. rightmost selected field is either the last fixed field ending at `fixedSize` or the dynamic tail
// starting at `fixedSize`), OP_SPLIT at cumulative offset `fixedSize` already aborts if length < fixedSize,
// enforcing the minimum length with zero extra opcodes.
export function destructuringReachesFixedSize(structType: StructType, targets: readonly { fieldName: string }[]): boolean {
  if (!structType.hasDynamicTail || targets.length === 0) return false;
  let rightmostIndex = -1;
  let rightmostLayout: StructFieldLayout | undefined;
  for (const target of targets) {
    const fieldIndex = structType.fields.findIndex((field) => field.name === target.fieldName);
    if (fieldIndex > rightmostIndex) {
      rightmostIndex = fieldIndex;
      rightmostLayout = structType.fields[fieldIndex];
    }
  }
  if (!rightmostLayout) return false;
  return (
    rightmostLayout.offset === structType.fixedSize ||
    (rightmostLayout.size !== undefined && rightmostLayout.offset + rightmostLayout.size === structType.fixedSize)
  );
}

function needsProofObligation(rawType: Type | undefined, structType: StructType): boolean {
  if (structType.fixedSize === 0) return false;
  if (rawType instanceof StructType) {
    if (rawType.name === structType.name) return false;
    return structType.hasDynamicTail
      ? rawType.fixedSize < structType.fixedSize
      : rawType.hasDynamicTail || rawType.fixedSize !== structType.fixedSize;
  }
  if (rawType instanceof BytesType) {
    if (rawType.bound === undefined) return true;
    return structType.hasDynamicTail ? rawType.bound < structType.fixedSize : rawType.bound !== structType.fixedSize;
  }
  return true;
}

// Fields marked `unused` are not read, unless reading them is what checks the length of the value. If all fields are
// unused, they are kept so that the destructured expression is still evaluated. This has to be determined before the
// expression is lowered, because lowering changes its type.
function getTargetsToRead(node: StructDestructuringNode, structType: StructType): StructDestructuringTarget[] {
  const usedTargets = node.targets.filter((target) => !target.modifiers.includes(Modifier.UNUSED));
  if (usedTargets.length === 0) return node.targets;

  const readingChecksLength = needsRuntimeLengthCheck(node.expression.type, structType);
  if (readingChecksLength && !destructuringReachesFixedSize(structType, usedTargets)) return node.targets;

  return usedTargets;
}

export function getIntFieldRange(field: StructFieldLayout): { min: bigint; max: bigint } {
  const bits = BigInt(field.intWidth! * 8);
  if (isUnsignedIntField(field)) return { min: 0n, max: 2n ** bits - 1n };

  // Script numbers use a sign bit, so the lowest value is the negated highest value
  const max = 2n ** (bits - 1n) - 1n;
  return { min: -max, max };
}

function isKeyOrSignatureType(type: Type): boolean {
  return type === PrimitiveType.PUBKEY || type === PrimitiveType.SIG || type === PrimitiveType.DATASIG;
}

// Fields read from another struct and casts from bytes of the right size already have the correct length
function hasGuaranteedLength(value: ExpressionNode, size: number): boolean {
  if (value instanceof StructFieldAccessNode) return true;
  return value instanceof CastNode && value.expression.type instanceof BytesType && value.expression.type.bound === size;
}

function createLengthRequire(target: ExpressionNode, structType: StructType, location: Location): RequireNode {
  const operator = structType.hasDynamicTail ? BinaryOperator.GE : BinaryOperator.EQ;
  const message = structType.hasDynamicTail
    ? `Struct '${structType.name}' requires at least ${structType.fixedSize} bytes`
    : `Struct '${structType.name}' requires exactly ${structType.fixedSize} bytes`;

  return createSizeRequire(target, operator, structType.fixedSize, message, location);
}

function createSizeRequire(
  target: ExpressionNode,
  operator: BinaryOperator,
  size: number,
  message: string,
  location: Location,
): RequireNode {
  const sizeOp = new UnaryOpNode(UnaryOperator.SIZE, target);
  sizeOp.location = location;
  sizeOp.type = PrimitiveType.INT;

  const condition = new BinaryOpNode(sizeOp, operator, createIntLiteral(size, location));
  condition.location = location;
  condition.type = PrimitiveType.BOOL;

  const requireNode = new RequireNode(condition, message);
  requireNode.location = location;
  return requireNode;
}

function isPureExpression(node: ExpressionNode): boolean {
  if (node instanceof IdentifierNode || node instanceof LiteralNode || node instanceof NullaryOpNode) {
    return true;
  }
  if (node instanceof CastNode) {
    if (node.isUnsafe) return isPureExpression(node.expression);
    if (node.type instanceof BytesType && node.type.bound === undefined && node.expression.type instanceof BytesType) {
      return isPureExpression(node.expression);
    }
    return false;
  }
  if (node instanceof InstantiationNode) {
    const className = node.identifier.name;
    if (
      className === Class.LOCKING_BYTECODE_P2PKH ||
      className === Class.LOCKING_BYTECODE_P2SH20 ||
      className === Class.LOCKING_BYTECODE_P2SH32
    ) {
      return node.parameters.every((param) => isPureExpression(param));
    }
    if (
      className === Class.LOCKING_BYTECODE_NULLDATA &&
      node.parameters.length === 1 &&
      node.parameters[0] instanceof ArrayNode
    ) {
      return node.parameters[0].elements.every(
        (el) => isPureExpression(el) && el.type instanceof BytesType && el.type.bound !== undefined && el.type.bound < 256,
      );
    }
  }
  return false;
}

// Ensures single-element struct lowering always carries a BytesType (even when the sole field
// is pubkey/sig/datasig), so downstream `int(SinglePubkeyStruct(...))` emits OP_BIN2NUM.
function wrapAsBytes(expression: ExpressionNode, targetType: BytesType, location: Location): ExpressionNode {
  if (expression.type instanceof BytesType) return withType(expression, targetType, location);
  return createUnsafeCast(targetType, expression, location);
}

// Changes the type without adding opcodes. The type of a cast decides what it compiles to, so casts can't be changed.
function withType(expression: ExpressionNode, type: Type, location: Location): ExpressionNode {
  if (expression instanceof CastNode) return createUnsafeCast(type, expression, location);
  expression.type = type;
  return expression;
}

function createUnsafeCast(type: Type, expression: ExpressionNode, location: Location): CastNode {
  const cast = new CastNode(type, expression, true);
  cast.location = location;
  return cast;
}

// Unsafe casts don't add opcodes, so an unsafe cast of a variable can be repeated like the variable itself
function isVariable(node: ExpressionNode): boolean {
  if (node instanceof CastNode && node.isUnsafe) return isVariable(node.expression);
  return node instanceof IdentifierNode;
}

function buildWithSegments(structType: StructType, updatesByIndex: Map<number, ExpressionNode>): Segment[] {
  const segments: Segment[] = [];
  let i = 0;

  while (i < structType.fields.length) {
    const replacement = updatesByIndex.get(i);
    if (replacement !== undefined) {
      segments.push({ kind: 'replace', expression: replacement });
      i += 1;
      continue;
    }

    const startIndex = i;
    while (i < structType.fields.length && !updatesByIndex.has(i)) {
      i += 1;
    }
    segments.push({ kind: 'unchanged', startIndex, endIndex: i - 1 });
  }

  return segments;
}

function rawFieldBytesType(field: StructFieldLayout): Type {
  if (field.intWidth !== undefined) return new BytesType(field.intWidth);
  return lowerType(field.type);
}

function isUnsignedIntField(field: StructFieldLayout): boolean {
  return Boolean(field.intUnsigned);
}

function createBytesToIntFieldRead(
  expression: ExpressionNode,
  field: StructFieldLayout,
  location: Location,
): ExpressionNode {
  if (!isUnsignedIntField(field)) {
    return createBytesToIntCast(expression, location);
  }

  // Appending a single 0x00 byte forces positive sign-magnitude interpretation in OP_BIN2NUM
  // for all N-byte little-endian unsigned bit patterns (including high bit set, e.g. 0x80000000..0xffffffff).
  const zeroByte = new HexLiteralNode(Uint8Array.of(0x00));
  zeroByte.location = location;
  zeroByte.type = new BytesType(1);
  const padded = new BinaryOpNode(expression, BinaryOperator.PLUS, zeroByte);
  padded.location = location;
  padded.type = new BytesType(field.intWidth! + 1);
  return createBytesToIntCast(padded, location);
}

function createBytesToIntCast(expression: ExpressionNode, location: Location): CastNode {
  const cast = new CastNode(PrimitiveType.INT, expression, false);
  cast.location = location;
  return cast;
}

function createToPaddedBytes(expression: ExpressionNode, width: number, location: Location): FunctionCallNode {
  const symbol = GLOBAL_SYMBOL_TABLE.get(GlobalFunction.TO_PADDED_BYTES)!;
  const identifier = new IdentifierNode(GlobalFunction.TO_PADDED_BYTES);
  identifier.location = location;
  identifier.symbol = symbol;
  identifier.type = symbol.type;

  const call = new FunctionCallNode(identifier, [expression, createIntLiteral(width, location)]);
  call.location = location;
  call.type = new BytesType(width);
  return call;
}

// Writes a number literal in a fixed number of bytes, using the shortest of `<bytes>` and `<number> <width> OP_NUM2BIN`
function createIntFieldLiteral(literal: IntLiteralNode, width: number, location: Location): ExpressionNode {
  const minimalBytes = encodeInt(literal.value);
  // An unsigned value that uses the highest bit needs an extra byte as a number, which is always 0x00
  const fitsAsNumber = minimalBytes.length <= width;
  const bytes = fitsAsNumber ? encodeIntAsFixedBytes(literal.value, width) : minimalBytes.slice(0, width);

  const bytesSize = scriptToBytecode([bytes]).length;
  const paddedSize = scriptToBytecode([minimalBytes, encodeInt(BigInt(width)), Op.OP_NUM2BIN]).length;
  if (fitsAsNumber && paddedSize < bytesSize) return createToPaddedBytes(literal, width, location);

  const hexLiteral = new HexLiteralNode(bytes);
  hexLiteral.location = location;
  hexLiteral.type = new BytesType(width);
  return hexLiteral;
}

function createTempTupleTarget(symbol: Symbol, location: Location): TupleAssignmentTarget {
  const identifier = new IdentifierNode(symbol.name);
  identifier.location = location;
  identifier.symbol = symbol;
  identifier.type = symbol.type;
  return {
    identifier,
    type: symbol.type,
    modifiers: [],
    isReassignment: false,
  };
}

function extractFieldExpression(
  target: ExpressionNode,
  structType: StructType,
  fieldIndex: number,
  field: StructFieldLayout,
  location: Location,
): ExpressionNode {
  const resultType = rawFieldBytesType(field);
  const isFirst = field.offset === 0;
  const isLast = fieldIndex === structType.fields.length - 1;

  if (isFirst && isLast) {
    return withType(target, resultType, location);
  }

  if (isFirst) {
    return createSplitIndex(target, field.size!, 0, location, resultType);
  }

  if (isLast) {
    return createSplitIndex(target, field.offset, 1, location, resultType);
  }

  return extractMiddle(target, field.offset, field.size!, location, resultType);
}

function extractSpanExpression(
  target: ExpressionNode,
  structType: StructType,
  startIndex: number,
  endIndex: number,
  location: Location,
): ExpressionNode {
  const startField = structType.fields[startIndex];
  const endField = structType.fields[endIndex];
  const isPrefix = startField.offset === 0;
  const isSuffix = endIndex === structType.fields.length - 1;

  if (isPrefix && isSuffix) {
    return target;
  }

  if (isPrefix) {
    const endOffset = endField.offset + endField.size!;
    return createSplitIndex(target, endOffset, 0, location, new BytesType(endOffset));
  }

  if (isSuffix) {
    const suffixType = structType.hasDynamicTail ? new BytesType() : new BytesType(structType.fixedSize - startField.offset);
    return createSplitIndex(target, startField.offset, 1, location, suffixType);
  }

  const endOffset = endField.offset + endField.size!;
  const size = endOffset - startField.offset;
  return extractMiddle(target, startField.offset, size, location, new BytesType(size));
}

function extractRelativeField(
  currentExpr: ExpressionNode,
  gap: number,
  size: number | undefined,
  isLastInStruct: boolean,
  location: Location,
  resultType: Type,
): ExpressionNode {
  if (gap === 0 && isLastInStruct) {
    return withType(currentExpr, resultType, location);
  }

  if (gap === 0) {
    return createSplitIndex(currentExpr, size!, 0, location, resultType);
  }

  if (isLastInStruct) {
    return createSplitIndex(currentExpr, gap, 1, location, resultType);
  }

  return extractMiddle(currentExpr, gap, size!, location, resultType);
}

function createIntLiteral(value: number, location: Location): IntLiteralNode {
  const literal = new IntLiteralNode(BigInt(value));
  literal.location = location;
  return literal;
}

function createSplit(
  left: ExpressionNode,
  index: number,
  location: Location,
  firstType: Type,
  secondType: Type,
): BinaryOpNode {
  const split = new BinaryOpNode(left, BinaryOperator.SPLIT, createIntLiteral(index, location));
  split.location = location;
  split.type = new TupleType([firstType, secondType]);
  return split;
}

function createSplitIndex(
  left: ExpressionNode,
  splitAt: number,
  tupleIndex: 0 | 1,
  location: Location,
  resultType: Type,
): TupleIndexOpNode {
  const split = createSplit(
    left,
    splitAt,
    location,
    tupleIndex === 0 ? resultType : new BytesType(splitAt),
    tupleIndex === 1 ? resultType : new BytesType(),
  );
  const indexed = new TupleIndexOpNode(split, tupleIndex);
  indexed.location = location;
  indexed.type = resultType;
  return indexed;
}

// Numbers up to 16 are encoded in a single byte
const MAX_SINGLE_BYTE_INT = 16;

// Both forms fail if the target is shorter than `offset + size`. Splitting at the offset first is smaller
// for fields that end after byte 16, because the second split then uses the (small) size of the field.
function extractMiddle(
  target: ExpressionNode,
  offset: number,
  size: number,
  location: Location,
  resultType: Type,
): ExpressionNode {
  const end = offset + size;
  if (end <= MAX_SINGLE_BYTE_INT || size > MAX_SINGLE_BYTE_INT) {
    return createSlice(target, offset, end, location, resultType);
  }

  const targetSize = target.type instanceof BytesType ? target.type.bound : undefined;
  const remainder = createSplitIndex(target, offset, 1, location, new BytesType(targetSize && targetSize - offset));
  return createSplitIndex(remainder, size, 0, location, resultType);
}

function createSlice(
  element: ExpressionNode,
  startOffset: number,
  endOffset: number,
  location: Location,
  resultType: Type,
): SliceNode {
  const slice = new SliceNode(element, createIntLiteral(startOffset, location), createIntLiteral(endOffset, location));
  slice.location = location;
  slice.type = resultType;
  return slice;
}

function concatenateExpressions(expressions: ExpressionNode[], location: Location, finalType: BytesType): ExpressionNode {
  if (expressions.length === 1) {
    return wrapAsBytes(expressions[0], finalType, location);
  }

  let acc = expressions[0];
  for (let i = 1; i < expressions.length; i += 1) {
    const concat = new BinaryOpNode(acc, BinaryOperator.PLUS, expressions[i]);
    concat.location = location;
    concat.type = i === expressions.length - 1 ? finalType : new BytesType();
    acc = concat;
  }
  return acc;
}

function createBindingVarDef(
  target: StructDestructuringTarget,
  expression: ExpressionNode,
  location: Location,
): VariableDefinitionNode {
  const varDef = new VariableDefinitionNode(target.type!, target.modifiers, target.identifier.name, expression);
  varDef.location = location;
  varDef.symbol = target.identifier.symbol;
  return varDef;
}

function toTupleTarget(target: StructDestructuringTarget): TupleAssignmentTarget {
  return {
    identifier: target.identifier,
    type: target.type,
    modifiers: target.modifiers,
    isReassignment: false,
  };
}

function createTempVarDef(symbol: Symbol, expression: ExpressionNode, location: Location): VariableDefinitionNode {
  const varDef = new VariableDefinitionNode(symbol.type, [], symbol.name, expression);
  varDef.location = location;
  varDef.symbol = symbol;
  return varDef;
}

function createTempRef(symbol: Symbol, location: Location): IdentifierNode {
  const identifier = new IdentifierNode(symbol.name);
  identifier.location = location;
  identifier.symbol = symbol;
  identifier.type = symbol.type;
  symbol.references.push({ kind: ReferenceKind.READ, node: identifier });
  return identifier;
}

// Deep-clones lowered expressions so cloned `IdentifierNode` instances have distinct object
// identities (required by `opRolls` reference equality checks in `GenerateTargetTraversal`).
function cloneExpression(node: ExpressionNode): ExpressionNode {
  if (node instanceof IdentifierNode) {
    const clone = new IdentifierNode(node.name);
    clone.location = node.location;
    clone.symbol = node.symbol;
    clone.type = node.type;
    if (node.symbol) {
      node.symbol.references.push({ kind: ReferenceKind.READ, node: clone });
    }
    return clone;
  }

  if (node instanceof BinaryOpNode) {
    const clone = new BinaryOpNode(cloneExpression(node.left), node.operator, cloneExpression(node.right));
    clone.location = node.location;
    clone.type = node.type;
    return clone;
  }

  if (node instanceof UnaryOpNode) {
    const clone = new UnaryOpNode(node.operator, cloneExpression(node.expression));
    clone.location = node.location;
    clone.type = node.type;
    return clone;
  }

  if (node instanceof NullaryOpNode) {
    const clone = new NullaryOpNode(node.operator);
    clone.location = node.location;
    clone.type = node.type;
    return clone;
  }

  if (node instanceof SliceNode) {
    const clone = new SliceNode(cloneExpression(node.element), cloneExpression(node.start), cloneExpression(node.end));
    clone.location = node.location;
    clone.type = node.type;
    return clone;
  }

  if (node instanceof TupleIndexOpNode) {
    const clone = new TupleIndexOpNode(cloneExpression(node.tuple), node.index);
    clone.location = node.location;
    clone.type = node.type;
    return clone;
  }

  if (node instanceof CastNode) {
    const clone = new CastNode(node.type, cloneExpression(node.expression), node.isUnsafe);
    clone.location = node.location;
    return clone;
  }

  if (node instanceof FunctionCallNode) {
    const clone = new FunctionCallNode(
      cloneExpression(node.identifier) as IdentifierNode,
      node.parameters.map(cloneExpression),
    );
    clone.location = node.location;
    clone.type = node.type;
    clone.isUnsafeStructCast = node.isUnsafeStructCast;
    clone.isCheckedStructCast = node.isCheckedStructCast;
    return clone;
  }

  if (node instanceof InstantiationNode) {
    const clone = new InstantiationNode(
      cloneExpression(node.identifier) as IdentifierNode,
      node.parameters.map(cloneExpression),
    );
    clone.location = node.location;
    clone.type = node.type;
    return clone;
  }

  if (node instanceof ArrayNode) {
    const clone = new ArrayNode(node.elements.map(cloneExpression));
    clone.location = node.location;
    clone.type = node.type;
    return clone;
  }

  if (node instanceof BoolLiteralNode) {
    const clone = new BoolLiteralNode(node.value);
    clone.location = node.location;
    clone.constant = node.constant;
    return clone;
  }

  if (node instanceof IntLiteralNode) {
    const clone = new IntLiteralNode(node.value);
    clone.location = node.location;
    clone.constant = node.constant;
    return clone;
  }

  if (node instanceof StringLiteralNode) {
    const clone = new StringLiteralNode(node.value, node.quote);
    clone.location = node.location;
    clone.constant = node.constant;
    return clone;
  }

  if (node instanceof HexLiteralNode) {
    const clone = new HexLiteralNode(node.value.slice());
    clone.location = node.location;
    clone.constant = node.constant;
    return clone;
  }

  throw new Error(`Internal error: unhandled expression node in cloneExpression: ${node.constructor.name}`);
}
