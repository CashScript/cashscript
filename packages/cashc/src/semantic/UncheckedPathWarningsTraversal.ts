import {
  BinaryOpNode,
  BlockNode,
  BranchNode,
  ContractNode,
  DoWhileNode,
  ForNode,
  FunctionCallNode,
  FunctionDefinitionNode,
  IdentifierNode,
  IntLiteralNode,
  Node,
  RequireNode,
  SourceFileNode,
  TimeOpNode,
  VariableDefinitionNode,
  WhileNode,
} from '../ast/AST.js';
import AstTraversal from '../ast/AstTraversal.js';
import { BinaryOperator } from '../ast/Operator.js';
import { CashScriptWarningListener, UncheckedPathWarning } from '../Warnings.js';

// Whether a global function passes a check on every path, so that every function is only analysed once
type KnownFunctions = Map<FunctionDefinitionNode, boolean>;

// Warns about contract functions with a path that does not pass any require statement, so that anyone can spend through it
// (e.g. an if-statement without an else, or a loop that runs zero times). It does not compare conditions with each other,
// and does not count the length checks that the compiler adds, since those don't restrict who can spend.
export default class UncheckedPathWarningsTraversal extends AstTraversal {
  private knownFunctions: KnownFunctions = new Map();

  constructor(private warningListener: CashScriptWarningListener) {
    super();
  }

  visitSourceFile(node: SourceFileNode): Node {
    node.contract = this.visitOptional(node.contract) as ContractNode | undefined;
    return node;
  }

  visitFunctionDefinition(node: FunctionDefinitionNode): Node {
    if (!everyPathHasCheck(node.body, this.knownFunctions)) this.warningListener(new UncheckedPathWarning(node));
    return node;
  }
}

function everyPathHasCheck(node: Node, knownFunctions: KnownFunctions): boolean {
  const finder = new CheckFinder(knownFunctions);
  finder.visit(node);
  return finder.foundCheck;
}

// Only looks at code that always runs: both branches of an if-else need a check, and most loops can run zero times
class CheckFinder extends AstTraversal {
  foundCheck = false;

  constructor(private knownFunctions: KnownFunctions) {
    super();
  }

  visitRequire(node: RequireNode): Node {
    this.foundCheck = true;
    return node;
  }

  visitTimeOp(node: TimeOpNode): Node {
    this.foundCheck = true;
    return node;
  }

  visitBranch(node: BranchNode): Node {
    this.visit(node.condition);
    if (node.elseBlock && this.hasCheck(node.ifBlock) && this.hasCheck(node.elseBlock)) this.foundCheck = true;
    return node;
  }

  visitWhile(node: WhileNode): Node {
    this.visit(node.condition);
    return node;
  }

  visitFor(node: ForNode): Node {
    this.visit(node.init);
    this.visit(node.condition);
    if (runsAtLeastOnce(node)) this.visit(node.block);
    return node;
  }

  visitDoWhile(node: DoWhileNode): Node {
    this.visit(node.block);
    this.visit(node.condition);
    return node;
  }

  visitFunctionCall(node: FunctionCallNode): Node {
    this.visitList(node.parameters);

    const definition = node.identifier.symbol?.definition;
    if (definition instanceof FunctionDefinitionNode && this.functionHasCheck(definition)) this.foundCheck = true;

    return node;
  }

  private functionHasCheck(definition: FunctionDefinitionNode): boolean {
    if (!this.knownFunctions.has(definition)) {
      this.knownFunctions.set(definition, false); // a recursive call does not count as a check by itself
      this.knownFunctions.set(definition, this.hasCheck(definition.body));
    }

    return this.knownFunctions.get(definition)!;
  }

  private hasCheck(block: BlockNode | Node): boolean {
    return everyPathHasCheck(block, this.knownFunctions);
  }
}

// Recognises loops such as `for (int i = 0; i < 3; i++)`, where the first comparison is between two known numbers
function runsAtLeastOnce({ init, condition }: ForNode): boolean {
  if (!(init instanceof VariableDefinitionNode) || !(init.expression instanceof IntLiteralNode)) return false;
  if (!(condition instanceof BinaryOpNode) || !(condition.right instanceof IntLiteralNode)) return false;
  if (!(condition.left instanceof IdentifierNode) || condition.left.name !== init.name) return false;

  const start = init.expression.value;
  const end = condition.right.value;
  if (condition.operator === BinaryOperator.LT) return start < end;
  if (condition.operator === BinaryOperator.LE) return start <= end;
  if (condition.operator === BinaryOperator.GT) return start > end;
  if (condition.operator === BinaryOperator.GE) return start >= end;
  return false;
}
