// Loops are handled in three ways, tried in order:
// 1. unrolled, when the loop condition folds to a constant on every iteration (a literal bound): each iteration is
//    evaluated like straight-line code;
// 2. quantified, for a strictly counted loop: `i < E` or `i <= E` with E unchanged by the loop, the counter only
//    updated by a final `i = i + 1` (the for-update, or the last statement of a while body). The body is evaluated
//    once with i as the counter; every other variable the loop assigns is unknown inside the loop;
// 3. otherwise data-dependent: the body (and the condition and update) is evaluated once with every loop-carried
//    variable unknown, and its checks are reported as not analysed.
// Every check inside a loop keeps the loop as a condition (see summary-output.ts).
import {
  AssignNode,
  AstTraversal,
  BinaryOpNode,
  BlockNode,
  DoWhileNode,
  ForNode,
  IdentifierNode,
  IntLiteralNode,
  Node,
  StatementNode,
  TupleAssignmentNode,
  WhileNode,
} from 'cashc/dist/frontend.js';
import type { Interpreter } from './interpreter.js';
import type { LoopSummary } from './types.js';
import { binary, concreteBool, int, LoopContext, SymValue } from './values.js';

export type LoopNode = WhileNode | DoWhileNode | ForNode;

export type LoopInfo = LoopSummary & { carried?: string[] };

export function executeLoop(interpreter: Interpreter, node: LoopNode): bigint {
  const saved = {
    scopes: interpreter.snapshot(),
    facts: interpreter.facts.length,
    skipped: interpreter.skipped.length,
    loopIds: interpreter.loopIds,
  };
  const unrolled = tryUnroll(interpreter, node);
  if (unrolled) {
    interpreter.loops.push({ line: node.location.start.line, handling: 'unrolled', iterations: unrolled.iterations });
    return unrolled.paths;
  }
  interpreter.scopes = saved.scopes;
  interpreter.facts.length = saved.facts;
  interpreter.skipped.length = saved.skipped;
  interpreter.loopIds = saved.loopIds;
  return evaluateSymbolically(interpreter, node);
}

function tryUnroll(interpreter: Interpreter, node: LoopNode): { paths: bigint; iterations: number } | undefined {
  const isFor = node instanceof ForNode;
  let paths = 1n;
  let iterations = 0;
  if (isFor) {
    interpreter.scopes.push(new Map());
    interpreter.execute(node.init);
  }
  if (node instanceof DoWhileNode) {
    paths *= interpreter.executeBlock(node.block);
    iterations++;
  }
  for (;;) {
    const condition = concreteBool(interpreter.evaluate(node.condition));
    if (condition === undefined) return undefined;
    if (!condition) break;
    if (++iterations > interpreter.limits.unroll || interpreter.exhausted) return undefined;
    paths *= interpreter.executeBlock(node.block);
    if (isFor) interpreter.execute(node.update);
  }
  if (iterations === 0) skipLoopBody(interpreter, node);
  if (isFor) interpreter.scopes.pop();
  return { paths, iterations };
}

// A loop that runs zero times: unreachable, unless the budget ran out on the way (in a `for` init or the condition),
// in which case nothing computed since is trusted and the body is not analysed
function skipLoopBody(interpreter: Interpreter, node: LoopNode): void {
  const parts = node instanceof ForNode ? [node.block, node.update] : [node.block];
  for (const part of parts) {
    if (interpreter.exhausted) interpreter.skipExhausted(part);
    else interpreter.skip(part, 'unreachable', 'the loop runs zero times');
  }
}

function evaluateSymbolically(interpreter: Interpreter, node: LoopNode): bigint {
  const isFor = node instanceof ForNode;
  if (isFor) {
    interpreter.scopes.push(new Map());
    interpreter.execute(node.init);
  }
  const assigned = assignedNames(node);
  const carried = [...assigned].filter((name) => interpreter.lookup(name) !== undefined);
  const loop = createLoopContext(interpreter, node, carried);
  for (const name of carried) interpreter.assign(name, { t: 'loopVariable', name, loop, isCounter: name === loop.counter });
  interpreter.loops.push({ line: loop.line, handling: loop.kind, carried, condition: interpreter.text(node.condition) });

  interpreter.loopStack.push(loop);
  const paths = evaluateIteration(interpreter, node, loop);
  interpreter.loopStack.pop();
  if (isFor) interpreter.scopes.pop();

  // after the loop a carried variable holds whatever the loop left in it: named, not followed
  for (const name of carried) interpreter.assign(name, { t: 'loopResult', name, loop });
  return paths;
}

// One symbolic iteration: the condition (as a guard for a data-dependent while or for loop), the body, the
// for-update and the do-while condition, so the checks of helpers called there are recorded too
function evaluateIteration(interpreter: Interpreter, node: LoopNode, loop: LoopContext): bigint {
  const runBody = (): bigint => {
    const paths = interpreter.executeBlock(node.block);
    if (node instanceof ForNode) interpreter.execute(node.update);
    if (node instanceof DoWhileNode) interpreter.evaluate(node.condition);
    return paths;
  };
  if (loop.kind === 'dataDependent' && !(node instanceof DoWhileNode)) {
    return interpreter.underGuard(interpreter.evaluate(node.condition), runBody);
  }
  return runBody();
}

function createLoopContext(interpreter: Interpreter, node: LoopNode, carried: string[]): LoopContext {
  const base = { id: ++interpreter.loopIds, line: node.location.start.line, file: interpreter.location(node).file };
  const counted = detectCountedLoop(node, carried);
  if (!counted) return { ...base, kind: 'dataDependent' };
  const bound: SymValue = interpreter.evaluate(counted.bound);
  return {
    ...base,
    kind: 'counted',
    counter: counted.counter,
    from: interpreter.lookup(counted.counter),
    to: counted.inclusive ? binary('+', bound, int(1)) : bound,
  };
}

// `i < E` or `i <= E`, E unchanged by the loop, and `i = i + 1` as the only assignment of i, placed last
function detectCountedLoop(
  node: LoopNode,
  carried: string[],
): { counter: string; bound: BinaryOpNode['right']; inclusive: boolean } | undefined {
  if (node instanceof DoWhileNode) return undefined;
  const c = node.condition;
  if (!(c instanceof BinaryOpNode) || !['<', '<='].includes(c.operator) || !(c.left instanceof IdentifierNode))
    return undefined;
  const counter = c.left.name;
  if (!carried.includes(counter) || identifiersIn(c.right).some((name) => carried.includes(name))) return undefined;
  const statements = node.block.statements ?? [];
  const update = node instanceof ForNode ? node.update : statements[statements.length - 1];
  const rest = node instanceof ForNode ? statements : statements.slice(0, -1);
  if (!(update instanceof AssignNode) || !isIncrementOf(update, counter)) return undefined;
  if (rest.some((s) => assignedNames(s).has(counter))) return undefined;
  return { counter, bound: c.right, inclusive: c.operator === '<=' };
}

function isIncrementOf(update: AssignNode, counter: string): boolean {
  const e = update.expression;
  return (
    update.identifier.name === counter &&
    e instanceof BinaryOpNode &&
    e.operator === '+' &&
    e.left instanceof IdentifierNode &&
    e.left.name === counter &&
    e.right instanceof IntLiteralNode &&
    e.right.value === 1n
  );
}

// ------------------------------------------------------------------ traversals

// The variables a statement (or loop, including its for-update) assigns
function assignedNames(node: StatementNode | BlockNode): Set<string> {
  const collector = new AssignmentCollector();
  collector.visit(node);
  return collector.names;
}

class AssignmentCollector extends AstTraversal {
  names = new Set<string>();

  visitAssign(node: AssignNode): Node {
    this.names.add(node.identifier.name);
    return super.visitAssign(node);
  }

  visitTupleAssignment(node: TupleAssignmentNode): Node {
    node.targets.filter((t) => t.isReassignment).forEach((t) => this.names.add(t.identifier.name));
    return super.visitTupleAssignment(node);
  }
}

function identifiersIn(node: Node): string[] {
  const collector = new IdentifierCollector();
  collector.visit(node);
  return collector.names;
}

class IdentifierCollector extends AstTraversal {
  names: string[] = [];

  visitIdentifier(node: IdentifierNode): Node {
    this.names.push(node.name);
    return node;
  }
}
