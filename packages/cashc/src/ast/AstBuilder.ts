import { ParseTree, ParseTreeVisitor } from 'antlr4';
import { hexToBin } from '@bitauth/libauth';
import { parseType, StructType, Type } from '@cashscript/utils';
import {
  Node,
  SourceFileNode,
  ImportNode,
  ContractNode,
  ParameterNode,
  VariableDefinitionNode,
  FunctionDefinitionNode,
  ConstantDefinitionNode,
  StructDefinitionNode,
  StructFieldNode,
  StructDestructuringNode,
  StructLiteralNode,
  StructFieldAccessNode,
  StructWithNode,
  StructFieldInit,
  FunctionKind,
  AssignNode,
  IdentifierNode,
  BranchNode,
  CastNode,
  FunctionCallNode,
  UnaryOpNode,
  BinaryOpNode,
  BoolLiteralNode,
  IntLiteralNode,
  HexLiteralNode,
  StringLiteralNode,
  ExpressionNode,
  StatementNode,
  LiteralNode,
  BlockNode,
  TimeOpNode,
  ArrayNode,
  TupleIndexOpNode,
  RequireNode,
  ReturnNode,
  InstantiationNode,
  TupleAssignmentNode,
  NullaryOpNode,
  ConsoleStatementNode,
  ConsoleParameterNode,
  FunctionCallStatementNode,
  SliceNode,
  DoWhileNode,
  WhileNode,
  ForNode,
} from './AST.js';
import { UnaryOperator, BinaryOperator, NullaryOperator } from './Operator.js';
import type {
  ImportDirectiveContext,
  ContractDefinitionContext,
  ContractFunctionDefinitionContext,
  GlobalFunctionDefinitionContext,
  ConstantDefinitionContext,
  StructDefinitionContext,
  StructFieldDefinitionContext,
  StructDestructuringContext,
  StructLiteralContext,
  UnsafeStructCastContext,
  CheckedStructCastContext,
  StructWithContext,
  FieldAccessContext,
  StructFieldInitContext,
  TypeNameContext,
  ReturnStatementContext,
  FunctionCallStatementContext,
  VariableDefinitionContext,
  TupleAssignmentContext,
  ParameterContext,
  AssignStatementContext,
  IfStatementContext,
  FunctionCallContext,
  CastContext,
  LiteralContext,
  SourceFileContext,
  BlockContext,
  TimeOpStatementContext,
  ArrayContext,
  ParenthesisedContext,
  FunctionCallExpressionContext,
  UnaryOpContext,
  BinaryOpContext,
  IdentifierContext,
  LiteralExpressionContext,
  TupleIndexOpContext,
  RequireStatementContext,
  InstantiationContext,
  NullaryOpContext,
  UnaryIntrospectionOpContext,
  ConsoleStatementContext,
  ConsoleParameterContext,
  StatementContext,
  NonControlStatementContext,
  ControlStatementContext,
  RequireMessageContext,
  SliceContext,
  DoWhileStatementContext,
  LoopStatementContext,
  WhileStatementContext,
  ForStatementContext,
  ForInitContext,
  FunctionBodyContext,
} from '../grammar/CashScriptParser.js';
import CashScriptVisitor from '../grammar/CashScriptVisitor.js';
import { Location } from './Location.js';
import { Modifier, NumberUnit, TimeOp } from './Globals.js';
import { extractVersionConstraints } from './Pragma.js';
import { ParseError } from '../Errors.js';

export default class AstBuilder extends ParseTreeVisitor<Node> implements CashScriptVisitor<Node> {
  constructor(private tree: ParseTree) {
    super();
  }

  defaultResult(): Node {
    return new BoolLiteralNode(false);
  }

  build(): Node {
    return this.visit(this.tree);
  }

  visitSourceFile(ctx: SourceFileContext): SourceFileNode {
    const pragmas = ctx.pragmaDirective_list().flatMap(extractVersionConstraints);

    const imports = ctx.importDirective_list().map((directive) => this.visit(directive) as ImportNode);

    const functions: FunctionDefinitionNode[] = [];
    const constants: ConstantDefinitionNode[] = [];
    const structs: StructDefinitionNode[] = [];
    let contract: ContractNode | undefined;

    ctx.topLevelDefinition_list().forEach((def) => {
      if (def.globalFunctionDefinition()) {
        functions.push(this.visit(def.globalFunctionDefinition()) as FunctionDefinitionNode);
      } else if (def.constantDefinition()) {
        constants.push(this.visit(def.constantDefinition()) as ConstantDefinitionNode);
      } else if (def.structDefinition()) {
        structs.push(this.visit(def.structDefinition()) as StructDefinitionNode);
      } else if (def.contractDefinition()) {
        if (contract) {
          throw new ParseError('A source file may define at most one contract', Location.fromCtx(def.contractDefinition()));
        }
        contract = this.visit(def.contractDefinition()) as ContractNode;
      }
    });

    const sourceFileNode = new SourceFileNode(contract, functions, constants, imports, pragmas, structs);
    sourceFileNode.location = Location.fromCtx(ctx);
    return sourceFileNode;
  }

  visitStructDefinition(ctx: StructDefinitionContext): StructDefinitionNode {
    const name = ctx.Identifier().getText();
    const fields = ctx.structFieldDefinition_list().map((field) => this.visit(field) as StructFieldNode);
    const structDefinition = new StructDefinitionNode(name, fields);
    structDefinition.location = Location.fromCtx(ctx);
    return structDefinition;
  }

  visitStructFieldDefinition(ctx: StructFieldDefinitionContext): StructFieldNode {
    const type = parseTypeName(ctx.typeName());
    const name = ctx.Identifier().getText();
    const field = new StructFieldNode(type, name);
    field.location = Location.fromCtx(ctx);
    return field;
  }

  visitConstantDefinition(ctx: ConstantDefinitionContext): ConstantDefinitionNode {
    const type = parseTypeName(ctx.typeName());
    const name = ctx.Identifier().getText();
    const value = this.visit(ctx.expression()) as ExpressionNode;
    const constantDefinition = new ConstantDefinitionNode(type, name, value);
    constantDefinition.location = Location.fromCtx(ctx);
    return constantDefinition;
  }

  visitImportDirective(ctx: ImportDirectiveContext): ImportNode {
    const raw = ctx.StringLiteral().getText();
    const importNode = new ImportNode(raw.substring(1, raw.length - 1));
    importNode.location = Location.fromCtx(ctx);
    return importNode;
  }

  visitContractDefinition(ctx: ContractDefinitionContext): ContractNode {
    const name = ctx.Identifier().getText();
    const parameters = ctx
      .parameterList()
      .parameter_list()
      .map((p) => this.visit(p) as ParameterNode);
    const functions = ctx.contractFunctionDefinition_list().map((f) => this.visit(f) as FunctionDefinitionNode);
    const contract = new ContractNode(name, parameters, functions);
    contract.location = Location.fromCtx(ctx);
    return contract;
  }

  visitContractFunctionDefinition(ctx: ContractFunctionDefinitionContext): FunctionDefinitionNode {
    return this.buildFunctionDefinition(ctx, FunctionKind.CONTRACT);
  }

  visitGlobalFunctionDefinition(ctx: GlobalFunctionDefinitionContext): FunctionDefinitionNode {
    const returnTypes =
      ctx.typeName_list().length > 0 ? ctx.typeName_list().map((typeName) => parseTypeName(typeName)) : undefined;
    return this.buildFunctionDefinition(ctx, FunctionKind.GLOBAL, returnTypes);
  }

  private buildFunctionDefinition(
    ctx: ContractFunctionDefinitionContext | GlobalFunctionDefinitionContext,
    kind: FunctionKind,
    returnTypes?: Type[],
  ): FunctionDefinitionNode {
    const name = ctx.Identifier().getText();
    const parameters = ctx
      .parameterList()
      .parameter_list()
      .map((p) => this.visit(p) as ParameterNode);
    const body = this.visit(ctx.functionBody()) as BlockNode;
    const functionDefinition = new FunctionDefinitionNode(kind, name, parameters, body, returnTypes);
    functionDefinition.location = Location.fromCtx(ctx);
    return functionDefinition;
  }

  visitFunctionBody(ctx: FunctionBodyContext): BlockNode {
    const statements = ctx.statement_list().map((s) => this.visit(s) as StatementNode);
    const block = new BlockNode(statements);
    block.location = Location.fromCtx(ctx);
    return block;
  }

  visitParameter(ctx: ParameterContext): ParameterNode {
    const type = parseTypeName(ctx.typeName());
    const modifiers = ctx.modifier_list().map((modifier) => modifier.getText() as Modifier);
    const name = ctx.Identifier().getText();
    const parameter = new ParameterNode(type, modifiers, name);
    parameter.location = Location.fromCtx(ctx);
    return parameter;
  }

  visitStatement(ctx: StatementContext): StatementNode {
    // Non-control statements include a trailing semicolon at the statement level.
    // Preserve legacy source-map behavior by assigning location from this wrapper rule.
    const statement = this.visit(ctx.getChild(0)) as StatementNode;

    if (ctx.nonControlStatement()) {
      statement.location = Location.fromCtx(ctx);
    }

    return statement;
  }

  visitNonControlStatement(ctx: NonControlStatementContext): StatementNode {
    return this.visit(ctx.getChild(0));
  }

  visitControlStatement(ctx: ControlStatementContext): StatementNode {
    return this.visit(ctx.getChild(0));
  }

  visitVariableDefinition(ctx: VariableDefinitionContext): VariableDefinitionNode {
    const type = parseTypeName(ctx.typeName());
    const modifiers = ctx.modifier_list().map((modifier) => modifier.getText() as Modifier);
    const name = ctx.Identifier().getText();
    const expression = this.visit(ctx.expression());
    const variableDefinition = new VariableDefinitionNode(type, modifiers, name, expression);
    variableDefinition.location = Location.fromCtx(ctx);
    return variableDefinition;
  }

  visitTupleAssignment(ctx: TupleAssignmentContext): TupleAssignmentNode {
    const expression = this.visit(ctx.expression());
    const targets = ctx.tupleTarget_list().map((target) => {
      const typeName = target.typeName();
      const identifier = new IdentifierNode(target.Identifier().getText());
      identifier.location = Location.fromToken(target.Identifier().symbol);
      return {
        identifier,
        type: typeName ? parseTypeName(typeName) : undefined,
        modifiers: target.modifier_list().map((modifier) => modifier.getText() as Modifier),
        isReassignment: !typeName,
      };
    });
    const tupleAssignment = new TupleAssignmentNode(targets, expression);
    tupleAssignment.location = Location.fromCtx(ctx);
    return tupleAssignment;
  }

  visitStructDestructuring(ctx: StructDestructuringContext): StructDestructuringNode {
    const structIdentifier = new IdentifierNode(ctx.Identifier().getText());
    structIdentifier.location = Location.fromToken(ctx.Identifier().symbol);

    const targets = ctx.structDestructuringTarget_list().map((target) => {
      const identifiers = target.Identifier_list();
      const fieldName = identifiers[0].getText();
      const bindingToken = identifiers.length > 1 ? identifiers[1] : identifiers[0];
      const identifier = new IdentifierNode(bindingToken.getText());
      identifier.location = Location.fromToken(bindingToken.symbol);
      return {
        fieldName,
        identifier,
        modifiers: target.modifier_list().map((modifier) => modifier.getText() as Modifier),
        location: Location.fromCtx(target),
      };
    });

    const expression = this.visit(ctx.expression()) as ExpressionNode;
    const node = new StructDestructuringNode(structIdentifier, targets, expression);
    node.location = Location.fromCtx(ctx);
    return node;
  }

  visitAssignStatement(ctx: AssignStatementContext): AssignNode {
    const identifier = new IdentifierNode(ctx.Identifier().getText());
    identifier.location = Location.fromToken(ctx.Identifier().symbol);

    const expression = this.createAssignExpression(ctx);
    const assign = new AssignNode(identifier, expression);
    assign.location = Location.fromCtx(ctx);
    return assign;
  }

  // Builds the right-hand side expression for an assignStatement, rewriting compound
  // forms (+=, -=, ++, --) as: identifier (+|-) rhs
  private createAssignExpression(ctx: AssignStatementContext): ExpressionNode {
    const op = ctx._op.text;

    if (op === '=') return this.visit(ctx.expression()) as ExpressionNode;

    const leftIdentifier = new IdentifierNode(ctx.Identifier().getText());
    leftIdentifier.location = Location.fromToken(ctx.Identifier().symbol);

    const binaryOperator = op === '+=' || op === '++' ? BinaryOperator.PLUS : BinaryOperator.MINUS;

    let right: ExpressionNode;
    if (op === '++' || op === '--') {
      right = new IntLiteralNode(1n);
      right.location = Location.fromCtx(ctx);
    } else {
      right = this.visit(ctx.expression()) as ExpressionNode;
    }

    const binaryOp = new BinaryOpNode(leftIdentifier, binaryOperator, right);
    binaryOp.location = Location.fromCtx(ctx);
    return binaryOp;
  }

  visitTimeOpStatement(ctx: TimeOpStatementContext): TimeOpNode {
    const expression = this.visit(ctx.expression());
    const message = ctx.requireMessage() ? this.createStringLiteral(ctx.requireMessage()).value : undefined;
    const timeOp = new TimeOpNode(ctx.TxVar().getText() as TimeOp, expression, message);
    timeOp.location = Location.fromCtx(ctx);

    return timeOp;
  }

  visitRequireStatement(ctx: RequireStatementContext): RequireNode {
    const expression = this.visit(ctx.expression());
    const message = ctx.requireMessage() ? this.createStringLiteral(ctx.requireMessage()).value : undefined;
    const require = new RequireNode(expression, message);
    require.location = Location.fromCtx(ctx);
    return require;
  }

  visitReturnStatement(ctx: ReturnStatementContext): ReturnNode {
    const expressions = ctx.expression_list().map((expression) => this.visit(expression) as ExpressionNode);
    const returnNode = new ReturnNode(expressions);
    returnNode.location = Location.fromCtx(ctx);
    return returnNode;
  }

  visitFunctionCallStatement(ctx: FunctionCallStatementContext): FunctionCallStatementNode {
    const functionCall = this.visit(ctx.functionCall()) as FunctionCallNode;
    const node = new FunctionCallStatementNode(functionCall);
    node.location = Location.fromCtx(ctx);
    return node;
  }

  visitIfStatement(ctx: IfStatementContext): BranchNode {
    const condition = this.visit(ctx.expression());
    const ifBlock = this.visit(ctx._ifBlock) as StatementNode;
    const elseBlock = ctx._elseBlock && (this.visit(ctx._elseBlock) as StatementNode);
    const branch = new BranchNode(condition, ifBlock, elseBlock);
    branch.location = Location.fromCtx(ctx);
    return branch;
  }

  visitLoopStatement(ctx: LoopStatementContext): StatementNode {
    if (ctx.doWhileStatement()) return this.visit(ctx.doWhileStatement()) as DoWhileNode;
    if (ctx.whileStatement()) return this.visit(ctx.whileStatement()) as WhileNode;
    if (ctx.forStatement()) return this.visit(ctx.forStatement()) as ForNode;
    throw new Error('Invalid loop statement');
  }

  visitDoWhileStatement(ctx: DoWhileStatementContext): DoWhileNode {
    const condition = this.visit(ctx.expression());
    const block = this.visit(ctx.block()) as BlockNode;
    const doWhile = new DoWhileNode(condition, block);
    doWhile.location = Location.fromCtx(ctx);
    return doWhile;
  }

  visitWhileStatement(ctx: WhileStatementContext): WhileNode {
    const condition = this.visit(ctx.expression());
    const block = this.visit(ctx.block()) as BlockNode;
    const whileStatement = new WhileNode(condition, block);
    whileStatement.location = Location.fromCtx(ctx);
    return whileStatement;
  }

  visitForStatement(ctx: ForStatementContext): ForNode {
    const init = this.visit(ctx.forInit()) as VariableDefinitionNode | AssignNode;
    const condition = this.visit(ctx.expression());
    const update = this.visit(ctx.assignStatement()) as AssignNode;
    const block = this.visit(ctx.block()) as BlockNode;
    const forStatement = new ForNode(init, condition, update, block);
    forStatement.location = Location.fromCtx(ctx);
    return forStatement;
  }

  visitForInit(ctx: ForInitContext): VariableDefinitionNode | AssignNode {
    if (ctx.variableDefinition()) {
      return this.visit(ctx.variableDefinition()) as VariableDefinitionNode;
    }

    if (ctx.assignStatement()) {
      return this.visit(ctx.assignStatement()) as AssignNode;
    }

    throw new Error('Invalid for-loop init statement');
  }

  visitBlock(ctx: BlockContext): BlockNode {
    const statements = ctx.statement_list().map((s) => this.visit(s) as StatementNode);
    const block = new BlockNode(statements);
    block.location = Location.fromCtx(ctx);
    return block;
  }

  visitParenthesised(ctx: ParenthesisedContext): ExpressionNode {
    return this.visit(ctx.expression());
  }

  visitCast(ctx: CastContext): CastNode {
    const rawType = ctx.typeCast().getText();
    const type = parseType(rawType.replace('unsafe_', ''));
    const isUnsafe = rawType.startsWith('unsafe_');
    const expression = this.visit(ctx._castable);
    const cast = new CastNode(type, expression, isUnsafe);
    cast.location = Location.fromCtx(ctx);
    return cast;
  }

  visitFunctionCallExpression(ctx: FunctionCallExpressionContext): FunctionCallNode {
    return this.visit(ctx.functionCall()) as FunctionCallNode;
  }

  visitStructLiteral(ctx: StructLiteralContext): StructLiteralNode {
    const identifier = new IdentifierNode(ctx.Identifier().getText());
    identifier.location = Location.fromToken(ctx.Identifier().symbol);
    const fields = ctx.structFieldInit_list().map((fieldCtx) => this.buildStructFieldInit(fieldCtx));
    const node = new StructLiteralNode(identifier, fields);
    node.location = Location.fromCtx(ctx);
    return node;
  }

  visitUnsafeStructCast(ctx: UnsafeStructCastContext): FunctionCallNode {
    const identifier = new IdentifierNode(ctx.Identifier().getText());
    identifier.location = Location.fromToken(ctx.Identifier().symbol);
    const parameters = ctx
      .expressionList()
      .expression_list()
      .map((e) => this.visit(e));
    const functionCall = new FunctionCallNode(identifier, parameters);
    functionCall.isUnsafeStructCast = true;
    functionCall.location = Location.fromCtx(ctx);
    return functionCall;
  }

  visitCheckedStructCast(ctx: CheckedStructCastContext): FunctionCallNode {
    const identifier = new IdentifierNode(ctx.Identifier().getText());
    identifier.location = Location.fromToken(ctx.Identifier().symbol);
    const parameters = ctx
      .expressionList()
      .expression_list()
      .map((e) => this.visit(e));
    const functionCall = new FunctionCallNode(identifier, parameters);
    functionCall.isCheckedStructCast = true;
    functionCall.location = Location.fromCtx(ctx);
    return functionCall;
  }

  visitStructWith(ctx: StructWithContext): StructWithNode {
    const target = this.visit(ctx.expression()) as ExpressionNode;
    const updates = ctx.structFieldInit_list().map((fieldCtx) => this.buildStructFieldInit(fieldCtx));
    const node = new StructWithNode(target, updates);
    node.location = Location.fromCtx(ctx);
    return node;
  }

  visitFieldAccess(ctx: FieldAccessContext): StructFieldAccessNode {
    const target = this.visit(ctx.expression()) as ExpressionNode;
    const fieldName = ctx.Identifier() ? ctx.Identifier().getText() : ctx.memberToken().getText().slice(1);
    const node = new StructFieldAccessNode(target, fieldName);
    node.location = Location.fromCtx(ctx);
    return node;
  }

  private buildStructFieldInit(ctx: StructFieldInitContext): StructFieldInit {
    return {
      name: ctx.Identifier().getText(),
      expression: this.visit(ctx.expression()) as ExpressionNode,
      location: Location.fromCtx(ctx),
    };
  }

  visitFunctionCall(ctx: FunctionCallContext): FunctionCallNode {
    const identifier = new IdentifierNode(ctx.Identifier().getText());
    identifier.location = Location.fromToken(ctx.Identifier().symbol);
    const parameters = ctx
      .expressionList()
      .expression_list()
      .map((e) => this.visit(e));
    const functionCall = new FunctionCallNode(identifier, parameters);
    functionCall.location = Location.fromCtx(ctx);
    return functionCall;
  }

  visitInstantiation(ctx: InstantiationContext): InstantiationNode {
    const identifier = new IdentifierNode(ctx.Identifier().getText());
    identifier.location = Location.fromToken(ctx.Identifier().symbol);
    const parameters = ctx
      .expressionList()
      .expression_list()
      .map((e) => this.visit(e));
    const instantiation = new InstantiationNode(identifier, parameters);
    instantiation.location = Location.fromCtx(ctx);
    return instantiation;
  }

  visitTupleIndexOp(ctx: TupleIndexOpContext): TupleIndexOpNode {
    const tuple = this.visit(ctx.expression());
    const index = parseInt(ctx._index.text, 10);
    const tupleIndexOp = new TupleIndexOpNode(tuple, index);
    tupleIndexOp.location = Location.fromCtx(ctx);
    return tupleIndexOp;
  }

  visitSlice(ctx: SliceContext): SliceNode {
    const element = this.visit(ctx._element);
    const start = this.visit(ctx._start);
    const end = this.visit(ctx._end);
    const slice = new SliceNode(element, start, end);
    slice.location = Location.fromCtx(ctx);
    return slice;
  }

  visitNullaryOp(ctx: NullaryOpContext): NullaryOpNode {
    const operator = ctx.getText() as NullaryOperator;
    const nullaryOp = new NullaryOpNode(operator);
    nullaryOp.location = Location.fromCtx(ctx);
    return nullaryOp;
  }

  visitUnaryIntrospectionOp(ctx: UnaryIntrospectionOpContext): UnaryOpNode {
    const operator = `${ctx._scope.text}[i]${ctx._op.text}` as UnaryOperator;
    const expression = this.visit(ctx.expression());
    const unaryOp = new UnaryOpNode(operator, expression);
    unaryOp.location = Location.fromCtx(ctx);
    return unaryOp;
  }

  visitUnaryOp(ctx: UnaryOpContext): UnaryOpNode {
    const operator = ctx._op.text as UnaryOperator;
    const expression = this.visit(ctx.expression());
    const unaryOp = new UnaryOpNode(operator, expression);
    unaryOp.location = Location.fromCtx(ctx);
    return unaryOp;
  }

  visitBinaryOp(ctx: BinaryOpContext): BinaryOpNode {
    const left = this.visit(ctx._left);
    const operator = ctx._op.text as BinaryOperator;
    const right = this.visit(ctx._right);
    const binaryOp = new BinaryOpNode(left, operator, right);
    binaryOp.location = Location.fromCtx(ctx);
    return binaryOp;
  }

  visitArray(ctx: ArrayContext): ArrayNode {
    const elements = ctx.expression_list().map((e) => this.visit(e));
    const array = new ArrayNode(elements);
    array.location = Location.fromCtx(ctx);
    return array;
  }

  visitIdentifier(ctx: IdentifierContext): IdentifierNode {
    const identifier = new IdentifierNode(ctx.Identifier().getText());
    identifier.location = Location.fromCtx(ctx);
    return identifier;
  }

  visitLiteralExpression(ctx: LiteralExpressionContext): LiteralNode {
    return this.createLiteral(ctx.literal());
  }

  createLiteral(ctx: LiteralContext): LiteralNode {
    if (ctx.BooleanLiteral()) {
      return this.createBooleanLiteral(ctx);
    }

    if (ctx.numberLiteral()) {
      return this.createIntLiteral(ctx);
    }

    if (ctx.StringLiteral()) {
      return this.createStringLiteral(ctx);
    }

    if (ctx.DateLiteral()) {
      return this.createDateLiteral(ctx);
    }

    if (ctx.HexLiteral()) {
      return this.createHexLiteral(ctx);
    }

    throw new Error(); // Should not happen
  }

  createBooleanLiteral(ctx: LiteralContext): BoolLiteralNode {
    const boolString = ctx.BooleanLiteral().getText();
    const boolValue = boolString === 'true';
    const booleanLiteral = new BoolLiteralNode(boolValue);
    booleanLiteral.location = Location.fromCtx(ctx);
    return booleanLiteral;
  }

  createIntLiteral(ctx: LiteralContext): IntLiteralNode {
    const numberCtx = ctx.numberLiteral();
    const numberString = numberCtx.NumberLiteral().getText();
    const numberUnit = numberCtx.NumberUnit()?.getText();
    const numberValue = parseNumberString(numberString) * BigInt(numberUnit ? NumberUnit[numberUnit.toUpperCase()] : 1);
    const intLiteral = new IntLiteralNode(numberValue);
    intLiteral.location = Location.fromCtx(ctx);
    return intLiteral;
  }

  createStringLiteral(ctx: LiteralContext | RequireMessageContext): StringLiteralNode {
    const rawString = ctx.StringLiteral().getText();
    const stringValue = rawString.substring(1, rawString.length - 1);
    const quote = rawString.substring(0, 1);
    const stringLiteral = new StringLiteralNode(stringValue, quote);
    stringLiteral.location = Location.fromCtx(ctx);
    return stringLiteral;
  }

  createDateLiteral(ctx: LiteralContext): IntLiteralNode {
    const rawString = ctx.DateLiteral().getText();
    const stringValue = rawString.substring(6, rawString.length - 2).trim();

    if (!/^\d\d\d\d-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(stringValue)) {
      throw new ParseError('Date should be in format `YYYY-MM-DDThh:mm:ss`', Location.fromCtx(ctx));
    }

    // Date literals should always be in UTC, so we append 'Z' to the string
    const timestamp = Math.round(Date.parse(`${stringValue}Z`) / 1000);

    if (Number.isNaN(timestamp)) {
      throw new ParseError(`Incorrectly formatted date "${stringValue}"`, Location.fromCtx(ctx));
    }

    const intLiteral = new IntLiteralNode(BigInt(timestamp));
    intLiteral.location = Location.fromCtx(ctx);
    return intLiteral;
  }

  createHexLiteral(ctx: LiteralContext): HexLiteralNode {
    const hexString = ctx.HexLiteral().getText().substring(2);

    if (hexString.length % 2 !== 0) {
      throw new ParseError(`Hex literal "0x${hexString}" should have an even number of digits`, Location.fromCtx(ctx));
    }

    const hexValue = hexToBin(hexString);
    const hexLiteral = new HexLiteralNode(hexValue);
    hexLiteral.location = Location.fromCtx(ctx);
    return hexLiteral;
  }

  visitConsoleStatement(ctx: ConsoleStatementContext): ConsoleStatementNode {
    const parameters = ctx
      .consoleParameterList()
      .consoleParameter_list()
      .map((p) => this.visit(p) as ConsoleParameterNode);

    const node = new ConsoleStatementNode(parameters);
    node.location = Location.fromCtx(ctx);
    return node;
  }

  visitConsoleParameter(ctx: ConsoleParameterContext): ConsoleParameterNode {
    const node = ctx.literal() ? this.createLiteral(ctx.literal()) : new IdentifierNode(ctx.Identifier().getText());
    node.location = Location.fromCtx(ctx);
    return node;
  }

  // For safety reasons, we throw an error when the "default" visitChildren is called. *All* nodes
  // must have a custom visit method, so that we can be sure that we've covered all cases.
  visitChildren(): Node {
    throw new Error('Safety Warning: Unhandled node in AST builder');
  }
}

const parseTypeName = (ctx: TypeNameContext): Type => {
  if (ctx.Identifier()) return new StructType(ctx.Identifier().getText());
  return parseType(ctx.getText());
};

const parseNumberString = (numberString: string): bigint => {
  const cleanedNumberString = numberString.replace(/_/g, '');

  const isScientificNotation = /[eE]/.test(cleanedNumberString);
  if (!isScientificNotation) return BigInt(cleanedNumberString);

  const [coefficient, exponent] = cleanedNumberString.split(/[eE]/);
  return BigInt(coefficient) * BigInt(10) ** BigInt(exponent);
};
