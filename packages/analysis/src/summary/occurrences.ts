// The checks of a function, counted from the AST alone: every require and time check in its body and, per call
// site, in every user function it calls (as the interpreter inlines them). A recursive call counts as one
// occurrence of its own, which the interpreter does not follow. This count is the oracle for the accounting: every
// occurrence has to end up analysed, not analysed, or unreachable, with its source.
import {
  AstTraversal,
  FunctionCallNode,
  FunctionDefinitionNode,
  Node,
  RequireNode,
  TimeOpNode,
} from 'cashc/dist/frontend.js';

export interface Occurrence {
  key: string;
  // the require or time check, or the call node of a recursive call
  node: RequireNode | TimeOpNode | FunctionCallNode;
  chain: FunctionCallNode[];
  recursive: boolean;
}

const ids = new WeakMap<Node, number>();
let nextId = 0;

function nodeId(node: Node): number {
  let id = ids.get(node);
  if (id === undefined) {
    id = ++nextId;
    ids.set(node, id);
  }
  return id;
}

export function occurrenceKey(chain: FunctionCallNode[], node: Node): string {
  return [...chain, node].map(nodeId).join('>');
}

// The occurrences under `node`, reached through `chain` (the call sites from the contract function), where
// `definitions` are the functions already on that chain
export function occurrencesIn(node: Node, chain: FunctionCallNode[], definitions: FunctionDefinitionNode[]): Occurrence[] {
  const collector = new OccurrenceCollector(chain, definitions);
  collector.visit(node);
  return collector.found;
}

class OccurrenceCollector extends AstTraversal {
  found: Occurrence[] = [];

  constructor(
    private chain: FunctionCallNode[],
    private definitions: FunctionDefinitionNode[],
  ) {
    super();
  }

  visitRequire(node: RequireNode): Node {
    this.record(node, false);
    return super.visitRequire(node);
  }

  visitTimeOp(node: TimeOpNode): Node {
    this.record(node, false);
    return super.visitTimeOp(node);
  }

  visitFunctionCall(node: FunctionCallNode): Node {
    super.visitFunctionCall(node);
    const definition = node.identifier.symbol?.definition;
    if (!(definition instanceof FunctionDefinitionNode)) return node;
    if (this.definitions.includes(definition)) this.record(node, true);
    else this.found.push(...occurrencesIn(definition.body, [...this.chain, node], [...this.definitions, definition]));
    return node;
  }

  private record(node: RequireNode | TimeOpNode | FunctionCallNode, recursive: boolean): void {
    this.found.push({ key: occurrenceKey(this.chain, node), node, chain: this.chain, recursive });
  }
}
