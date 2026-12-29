import { binToHex } from '@bitauth/libauth';
import { SymbolTable } from '../ast/SymbolTable.js';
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
  NonControlStatementNode,
  ExpressionNode,
} from '../ast/AST.js';
import AstTraversal from '../ast/AstTraversal.js';

export default class OutputSourceCodeTraversal extends AstTraversal {
  private indentationLevel: number = 0;
  output: string = '';

  private addOutput(s: string, indent: boolean = false): void {
    s = indent ? `${this.getIndentation()}${s}` : s;
    this.output += s;
  }

  private getIndentation(): string {
    return '    '.repeat(this.indentationLevel);
  }

  private indent(): void {
    this.indentationLevel += 1;
  }

  private unindent(): void {
    this.indentationLevel -= 1;
  }

  private outputSymbolTable(symbolTable?: SymbolTable): void {
    if (!symbolTable) return;
    this.addOutput(` --> ST: ${symbolTable}`);
  }

  visitSourceFile(node: SourceFileNode): Node {
    node.imports = this.visitList(node.imports) as ImportNode[];
    node.structs = this.visitList(node.structs) as StructDefinitionNode[];
    node.constants = this.visitList(node.constants) as ConstantDefinitionNode[];
    node.functions = this.visitList(node.functions) as FunctionDefinitionNode[];
    if (node.contract) node.contract = this.visit(node.contract) as ContractNode;
    return node;
  }

  visitImport(node: ImportNode): Node {
    this.addOutput(`import "${node.path}";\n`, true);
    return node;
  }

  visitContract(node: ContractNode): Node {
    this.addOutput(`contract ${node.name}(`, true);
    node.parameters = this.visitCommaList(node.parameters) as ParameterNode[];
    this.addOutput(') {');
    this.outputSymbolTable(node.symbolTable);
    this.addOutput('\n');

    this.indent();
    node.functions = this.visitList(node.functions) as FunctionDefinitionNode[];
    this.unindent();

    this.addOutput('}\n', true);
    return node;
  }

  visitFunctionDefinition(node: FunctionDefinitionNode): Node {
    this.addOutput(`function ${node.name}(`, true);
    node.parameters = this.visitCommaList(node.parameters) as ParameterNode[];
    this.addOutput(')');
    if (node.returnTypes) this.addOutput(` returns (${node.returnTypes.join(', ')})`);
    this.outputSymbolTable(node.symbolTable);
    this.addOutput(' ');

    node.body = this.visit(node.body) as BlockNode;
    this.addOutput('\n');

    return node;
  }

  visitConstantDefinition(node: ConstantDefinitionNode): Node {
    this.addOutput(`${node.type} constant ${node.name} = `, true);
    node.value = this.visit(node.value) as ExpressionNode;
    this.addOutput(';\n');
    return node;
  }

  visitStructDefinition(node: StructDefinitionNode): Node {
    this.addOutput(`struct ${node.name} {\n`, true);
    this.indent();
    node.fields = this.visitList(node.fields) as StructFieldNode[];
    this.unindent();
    this.addOutput('}\n', true);
    return node;
  }

  visitStructField(node: StructFieldNode): Node {
    this.addOutput(`${node.type} ${node.name};\n`, true);
    return node;
  }

  visitCommaList(list: Node[]): Node[] {
    return list.map((e, i) => {
      const visited = this.visit(e);
      if (i !== list.length - 1) {
        this.addOutput(', ');
      }
      return visited;
    });
  }

  visitParameter(node: ParameterNode): Node {
    const modifiers = node.modifiers.length > 0 ? `${node.modifiers.join(' ')} ` : '';
    this.addOutput(`${node.type} ${modifiers}${node.name}`);
    return node;
  }

  visitVariableDefinition(node: VariableDefinitionNode): Node {
    const modifiers = node.modifiers.length > 0 ? `${node.modifiers.join(' ')} ` : '';
    this.addOutput(`${node.type} ${modifiers}${node.name} = `, true);
    this.visit(node.expression);

    return node;
  }

  visitTupleAssignment(node: TupleAssignmentNode): Node {
    const targets = node.targets
      .map((target) => {
        if (target.isReassignment) return target.identifier.name;
        const modifiers = target.modifiers.length > 0 ? `${target.modifiers.join(' ')} ` : '';
        return `${target.type} ${modifiers}${target.identifier.name}`;
      })
      .join(', ');
    this.addOutput(`${targets} = `, true);
    this.visit(node.tuple);

    return node;
  }

  visitStructDestructuring(node: StructDestructuringNode): Node {
    const targets = node.targets
      .map((target) => {
        const modifiers = target.modifiers.length > 0 ? `${target.modifiers.join(' ')} ` : '';
        if (target.fieldName === target.identifier.name) {
          return `${modifiers}${target.fieldName}`;
        }
        return `${target.fieldName}: ${modifiers}${target.identifier.name}`;
      })
      .join(', ');
    this.addOutput(`${node.structIdentifier.name} { ${targets} } = `, true);
    this.visit(node.expression);
    return node;
  }

  visitAssign(node: AssignNode): Node {
    this.addOutput('', true);
    node.identifier = this.visit(node.identifier) as IdentifierNode;
    this.addOutput(' = ');
    node.expression = this.visit(node.expression);

    return node;
  }

  visitTimeOp(node: TimeOpNode): Node {
    this.addOutput(`require(${node.timeOp} >= `, true);
    node.expression = this.visit(node.expression);
    this.addOutput(')');
    return node;
  }

  visitRequire(node: RequireNode): Node {
    this.addOutput('require(', true);
    node.expression = this.visit(node.expression);

    if (node.message) {
      this.addOutput(`, "${node.message}"`);
    }

    this.addOutput(')');

    return node;
  }

  visitReturn(node: ReturnNode): Node {
    this.addOutput('return ', true);
    node.expressions = this.visitCommaList(node.expressions) as ExpressionNode[];
    return node;
  }

  visitFunctionCallStatement(node: FunctionCallStatementNode): Node {
    this.addOutput('', true);
    node.functionCall = this.visit(node.functionCall) as FunctionCallNode;
    return node;
  }

  visitConsoleStatement(node: ConsoleStatementNode): Node {
    this.addOutput('console.log(', true);
    node.parameters = this.visitCommaList(node.parameters) as ConsoleParameterNode[];
    this.addOutput(')');
    return node;
  }

  visitBranch(node: BranchNode): Node {
    this.addOutput('if (', true);
    node.condition = this.visit(node.condition);
    this.addOutput(') ');

    node.ifBlock = this.visit(node.ifBlock) as BlockNode;
    if (node.elseBlock) {
      this.addOutput(' else ');
      node.elseBlock = this.visit(node.elseBlock) as BlockNode;
    }

    this.addOutput('\n');

    return node;
  }

  visitDoWhile(node: DoWhileNode): Node {
    this.addOutput('do ', true);
    node.block = this.visit(node.block) as BlockNode;
    this.addOutput(' while (', true);
    node.condition = this.visit(node.condition);
    this.addOutput(');\n');
    return node;
  }

  visitWhile(node: WhileNode): Node {
    this.addOutput('while (', true);
    node.condition = this.visit(node.condition);
    this.addOutput(') ');
    node.block = this.visit(node.block) as BlockNode;
    this.addOutput('\n');
    return node;
  }

  visitFor(node: ForNode): Node {
    this.addOutput('for (', true);

    node.init = this.visit(node.init) as VariableDefinitionNode | AssignNode;
    this.addOutput('; ');
    node.condition = this.visit(node.condition);
    this.addOutput('; ');
    node.update = this.visit(node.update) as AssignNode;
    this.addOutput(') ');
    node.block = this.visit(node.block) as BlockNode;
    this.addOutput('\n');
    return node;
  }

  visitBlock(node: BlockNode): Node {
    this.addOutput('{');
    this.outputSymbolTable(node.symbolTable);
    this.addOutput('\n');

    this.indent();

    node.statements = node.statements?.map((n) => {
      const visited = this.visit(n);
      if (n instanceof NonControlStatementNode) this.addOutput(';\n');
      return visited;
    });

    this.unindent();
    this.addOutput('}', true);

    return node;
  }

  visitCast(node: CastNode): Node {
    this.addOutput(`${node.isUnsafe ? 'unsafe_' : ''}${node.type}(`);
    node.expression = this.visit(node.expression);
    this.addOutput(')');
    return node;
  }

  visitFunctionCall(node: FunctionCallNode): Node {
    node.identifier = this.visit(node.identifier) as IdentifierNode;
    if (node.isUnsafeStructCast) {
      this.addOutput('.unsafe');
    } else if (node.isCheckedStructCast) {
      this.addOutput('.check');
    }

    this.addOutput('(');
    node.parameters = this.visitCommaList(node.parameters);
    this.addOutput(')');

    return node;
  }

  visitStructLiteral(node: StructLiteralNode): Node {
    node.identifier = this.visit(node.identifier) as IdentifierNode;
    this.addOutput('({ ');
    node.fields.forEach((field, i) => {
      this.addOutput(`${field.name}: `);
      field.expression = this.visit(field.expression) as ExpressionNode;
      if (i !== node.fields.length - 1) this.addOutput(', ');
    });
    this.addOutput(' })');
    return node;
  }

  visitStructFieldAccess(node: StructFieldAccessNode): Node {
    node.target = this.visit(node.target) as ExpressionNode;
    this.addOutput(`.${node.fieldName}`);
    return node;
  }

  visitStructWith(node: StructWithNode): Node {
    node.target = this.visit(node.target) as ExpressionNode;
    this.addOutput('.with({ ');
    node.updates.forEach((update, i) => {
      this.addOutput(`${update.name}: `);
      update.expression = this.visit(update.expression) as ExpressionNode;
      if (i !== node.updates.length - 1) this.addOutput(', ');
    });
    this.addOutput(' })');
    return node;
  }

  visitInstantiation(node: InstantiationNode): Node {
    this.addOutput('new ');
    node.identifier = this.visit(node.identifier) as IdentifierNode;

    this.addOutput('(');
    node.parameters = this.visitCommaList(node.parameters);
    this.addOutput(')');

    return node;
  }

  visitTupleIndexOp(node: TupleIndexOpNode): Node {
    node.tuple = this.visit(node.tuple);
    this.addOutput(`[${node.index}]`);
    return node;
  }

  visitSlice(node: SliceNode): Node {
    node.element = this.visit(node.element);
    this.addOutput('.slice(');
    node.start = this.visit(node.start);
    this.addOutput(', ');
    node.end = this.visit(node.end);
    this.addOutput(')');
    return node;
  }

  visitBinaryOp(node: BinaryOpNode): Node {
    if (node.operator.startsWith('.')) {
      node.left = this.visit(node.left);
      this.addOutput(`${node.operator}(`);
      node.right = this.visit(node.right);
      this.addOutput(')');
      return node;
    }

    this.addOutput('(');
    node.left = this.visit(node.left);
    this.addOutput(` ${node.operator} `);
    node.right = this.visit(node.right);
    this.addOutput(')');
    return node;
  }

  visitUnaryOp(node: UnaryOpNode): Node {
    if (node.operator.startsWith('.')) {
      this.visit(node.expression);
      this.addOutput(node.operator);
      return node;
    }

    if (node.operator.includes('[i]')) {
      const [scope, op] = node.operator.split('[i]');
      this.addOutput(scope);
      this.addOutput('[');
      this.visit(node.expression);
      this.addOutput(']');
      this.addOutput(op);
      return node;
    }

    this.addOutput('(');
    this.addOutput(node.operator);
    node.expression = this.visit(node.expression);
    this.addOutput(')');
    return node;
  }

  visitNullaryOp(node: NullaryOpNode): Node {
    this.addOutput(node.operator);
    return node;
  }

  visitArray(node: ArrayNode): Node {
    this.addOutput('[');
    node.elements = this.visitCommaList(node.elements);
    this.addOutput(']');
    return node;
  }

  visitIdentifier(node: IdentifierNode): Node {
    this.addOutput(node.name);
    return node;
  }

  visitBoolLiteral(node: BoolLiteralNode): Node {
    this.addOutput(node.value.toString());
    return node;
  }

  visitIntLiteral(node: IntLiteralNode): Node {
    this.addOutput(node.value.toString());
    return node;
  }

  visitStringLiteral(node: StringLiteralNode): Node {
    this.addOutput(`${node.quote}${node.value}${node.quote}`);
    return node;
  }

  visitHexLiteral(node: HexLiteralNode): Node {
    this.addOutput(`0x${binToHex(node.value)}`);
    return node;
  }
}
