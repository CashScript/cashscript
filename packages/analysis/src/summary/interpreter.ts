// Symbolic evaluation of one contract function over the type-checked AST. Every require (and time check) reached
// becomes a Fact: the symbolic condition, the branch conditions it sits under (guards) and the loops around it.
// Locals are bound to symbolic values (constant and copy propagation), helper functions are inlined with their
// arguments bound, and if/else is evaluated on both sides with the environments merged into `ite` values.
//
// Wherever the interpreter does not follow the code (a branch whose condition is a constant, a recursive call, the
// call-depth limit, an unsupported statement) it registers the checks it skips, so none is dropped silently.
import {
  ArrayNode,
  AssignNode,
  AstTraversal,
  BinaryOpNode,
  BlockNode,
  BoolLiteralNode,
  BranchNode,
  CastNode,
  ConsoleStatementNode,
  ConstantDefinitionNode,
  DoWhileNode,
  ExpressionNode,
  ForNode,
  FunctionCallNode,
  FunctionCallStatementNode,
  FunctionDefinitionNode,
  HexLiteralNode,
  IdentifierNode,
  InstantiationNode,
  IntLiteralNode,
  LiteralNode,
  Node,
  NullaryOperator,
  NullaryOpNode,
  RequireNode,
  ReturnNode,
  SliceNode,
  SourceFileNode,
  StatementNode,
  StringLiteralNode,
  TimeOpNode,
  TupleAssignmentNode,
  TupleIndexOpNode,
  UnaryOpNode,
  VariableDefinitionNode,
  WhileNode,
} from 'cashc/dist/frontend.js';
import { executeLoop, LoopInfo } from './loops.js';
import { occurrenceKey, occurrencesIn } from './occurrences.js';
import {
  binary,
  bool,
  bytes,
  capSize,
  concreteBool,
  ifThenElse,
  int,
  IoKind,
  LoopContext,
  negate,
  opaque,
  SymValue,
  unary,
  withAlias,
} from './values.js';

export interface SourceUnit {
  ast: SourceFileNode;
  code: string;
  sources: Record<string, string>;
  fileName: string;
}

export interface SourceLocation {
  file: string;
  line: number;
  column: number;
}

export interface Fact {
  kind: 'require' | 'timeCheck';
  // for time checks: 'tx.time' or 'this.age'; the fact then reads `<timeOp> >= e`
  timeOp?: string;
  e: SymValue;
  guards: SymValue[];
  loops: LoopContext[];
  occurrence: string;
  location: SourceLocation;
  text: string;
  via: string[];
}

// A check the interpreter registered without evaluating it
export interface Skipped {
  occurrence: string;
  location: SourceLocation;
  text: string;
  reason: string;
  status: 'notAnalysed' | 'unreachable';
  // the transaction fields the check reads, at a literal index or (null) another one
  reads: FieldRead[];
}

export interface FieldRead {
  io: IoKind;
  field: string;
  index: number | null;
}

const INTROSPECTION: Record<string, [IoKind, string]> = {
  'tx.inputs[i].value': ['in', 'value'],
  'tx.inputs[i].lockingBytecode': ['in', 'lockingBytecode'],
  'tx.inputs[i].outpointTransactionHash': ['in', 'outpointTransactionHash'],
  'tx.inputs[i].outpointIndex': ['in', 'outpointIndex'],
  'tx.inputs[i].unlockingBytecode': ['in', 'unlockingBytecode'],
  'tx.inputs[i].sequenceNumber': ['in', 'sequenceNumber'],
  'tx.inputs[i].tokenCategory': ['in', 'tokenCategory'],
  'tx.inputs[i].nftCommitment': ['in', 'nftCommitment'],
  'tx.inputs[i].tokenAmount': ['in', 'tokenAmount'],
  'tx.outputs[i].value': ['out', 'value'],
  'tx.outputs[i].lockingBytecode': ['out', 'lockingBytecode'],
  'tx.outputs[i].tokenCategory': ['out', 'tokenCategory'],
  'tx.outputs[i].nftCommitment': ['out', 'nftCommitment'],
  'tx.outputs[i].tokenAmount': ['out', 'tokenAmount'],
};

// The analysis budget, in work units: a statement executed costs 1, a check reached FACT_COST. Large unrolled loops
// and helper fan-outs stop here instead of taking unbounded time and output.
export const DEFAULT_ANALYSIS_BUDGET = 20_000;
const FACT_COST = 10;

// How deep helper calls are followed, and how many iterations a loop with a constant bound is unrolled
export interface AnalysisLimits {
  budget: number;
  callDepth: number;
  unroll: number;
  // a wall-clock guard: past this many milliseconds the budget counts as exhausted
  timeLimitMs: number;
}

export const DEFAULT_LIMITS: AnalysisLimits = {
  budget: DEFAULT_ANALYSIS_BUDGET,
  callDepth: 10,
  unroll: 64,
  timeLimitMs: 60_000,
};
const BUDGET_EXCEEDED = 'analysis budget exceeded';
const INJECTED_GUARD_TEXT = 'require(tx.time >= tx.locktime) (injected by the compiler)';

export class Interpreter {
  scopes: Map<string, SymValue>[] = [new Map()];
  guards: SymValue[] = [];
  loopStack: LoopContext[] = [];
  facts: Fact[] = [];
  skipped: Skipped[] = [];
  loops: LoopInfo[] = [];
  loopIds = 0;
  private callChain: FunctionCallNode[] = [];
  private definitions: FunctionDefinitionNode[];
  private source: { code: string; file: string };
  private pathsFromCalls = 1n;
  private returnState?: { values?: SymValue[]; insideBranch: boolean; guardBase: number };
  // work done so far: statements executed (helper bodies and unrolled loops included) and checks reached
  work = 0;
  // set for good once the budget runs out: from then on nothing computed can be trusted, so no statement is
  // executed, no check is recorded, no helper returns a value and no branch is folded
  exhausted = false;
  private readonly deadline: number;

  constructor(
    readonly unit: SourceUnit,
    root: FunctionDefinitionNode,
    readonly limits: AnalysisLimits = DEFAULT_LIMITS,
  ) {
    this.deadline = Date.now() + limits.timeLimitMs;
    this.source = { code: unit.code, file: unit.fileName };
    this.definitions = [root];
  }

  // ------------------------------------------------------------ environment

  lookup(name: string): SymValue | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const value = this.scopes[i].get(name);
      if (value !== undefined) return value;
    }
    return undefined;
  }

  declare(name: string, value: SymValue): void {
    this.scopes[this.scopes.length - 1].set(name, value);
  }

  assign(name: string, value: SymValue): void {
    const scope = [...this.scopes].reverse().find((s) => s.has(name)) ?? this.scopes[this.scopes.length - 1];
    scope.set(name, value);
  }

  snapshot(): Map<string, SymValue>[] {
    return this.scopes.map((scope) => new Map(scope));
  }

  text(node: Node, source = this.source): string {
    try {
      return node.location.text(source.code).replace(/\s+/g, ' ').trim();
    } catch {
      return '?';
    }
  }

  location(node: Node, source = this.source): SourceLocation {
    return { file: source.file, line: node.location?.start.line ?? 0, column: node.location?.start.column ?? 0 };
  }

  // The file a node reached through this chain of calls sits in: that of the last function called
  sourceOf(chain: FunctionCallNode[]): { code: string; file: string } {
    const definition = chain.length ? chain[chain.length - 1].identifier.symbol?.definition : undefined;
    const file = definition instanceof FunctionDefinitionNode ? definition.sourceFile : undefined;
    return file ? { code: this.unit.sources[file] ?? '', file } : { code: this.unit.code, file: this.unit.fileName };
  }

  // Register every check under `node` as not evaluated, with why
  skip(node: Node, status: Skipped['status'], reason: string, chain = this.callChain, definitions = this.definitions): void {
    for (const occurrence of occurrencesIn(node, chain, definitions)) {
      const source = this.sourceOf(occurrence.chain);
      const location = this.location(occurrence.node, source);
      const text = this.checkText(occurrence.node, source);
      this.skipped.push({ occurrence: occurrence.key, location, text, reason, status, reads: fieldReads(occurrence.node) });
    }
  }

  // Register every check under `node` as not analysed because the budget ran out
  skipExhausted(node: Node): void {
    this.skip(node, 'notAnalysed', BUDGET_EXCEEDED);
  }

  checkText(node: Node, source = this.source): string {
    return node instanceof TimeOpNode && node.isGuard ? INJECTED_GUARD_TEXT : this.text(node, source);
  }

  // ------------------------------------------------------------ statements (each returns its number of control paths)

  executeBlock(block: StatementNode | BlockNode | undefined): bigint {
    if (!block) return 1n;
    if (!(block instanceof BlockNode)) return this.execute(block);
    this.scopes.push(new Map());
    let paths = 1n;
    for (const statement of block.statements ?? []) paths *= this.execute(statement);
    this.scopes.pop();
    return paths;
  }

  execute(statement: StatementNode): bigint {
    // past the budget, the rest of the function is not evaluated: its checks are listed as not analysed
    if (this.exhausted || ++this.work > this.limits.budget || Date.now() > this.deadline) {
      this.exhausted = true;
      this.skip(statement, 'notAnalysed', BUDGET_EXCEEDED);
      return 1n;
    }
    const outerPaths = this.pathsFromCalls;
    this.pathsFromCalls = 1n;
    const paths = this.executeStatement(statement) * this.pathsFromCalls;
    this.pathsFromCalls = outerPaths;
    return paths;
  }

  private executeStatement(s: StatementNode): bigint {
    if (s instanceof VariableDefinitionNode) this.declare(s.name, this.named(this.evaluate(s.expression), s.name));
    else if (s instanceof TupleAssignmentNode) this.executeTupleAssignment(s);
    else if (s instanceof AssignNode)
      this.assign(s.identifier.name, this.named(this.evaluate(s.expression), s.identifier.name));
    else if (s instanceof TimeOpNode) this.addFact(s, 'timeCheck', this.evaluate(s.expression), s.timeOp);
    else if (s instanceof RequireNode) this.addFact(s, 'require', this.evaluate(s.expression));
    else if (s instanceof FunctionCallStatementNode) this.evaluate(s.functionCall);
    else if (s instanceof ReturnNode) this.recordReturn(s);
    else if (s instanceof BranchNode) return this.executeBranch(s);
    else if (s instanceof WhileNode || s instanceof DoWhileNode || s instanceof ForNode) return executeLoop(this, s);
    else if (s instanceof BlockNode) return this.executeBlock(s);
    else if (!(s instanceof ConsoleStatementNode))
      this.skip(s, 'notAnalysed', `unsupported statement ${s.constructor.name}`);
    return 1n;
  }

  // a value named after the local it is assigned to; a helper's locals are marked, so the summary can prefer the
  // contract's own names
  private named(v: SymValue, name: string): SymValue {
    return withAlias(v, name, this.callChain.length > 0);
  }

  private executeTupleAssignment(s: TupleAssignmentNode): void {
    const tuple = this.evaluate(s.tuple);
    s.targets.forEach((target, i) => {
      const name = target.identifier.name;
      const value = this.named(tupleElement(tuple, i, this.text(s)), name);
      if (target.isReassignment) this.assign(name, value);
      else this.declare(name, value);
    });
  }

  private addFact(statement: RequireNode | TimeOpNode, kind: Fact['kind'], e: SymValue, timeOp?: string): void {
    // a check whose expression ran out of budget (in a helper it calls, say) holds values that cannot be trusted
    this.work += FACT_COST;
    if (this.exhausted || this.work > this.limits.budget) {
      this.exhausted = true;
      this.skip(statement, 'notAnalysed', BUDGET_EXCEEDED);
      return;
    }
    this.facts.push({
      kind,
      timeOp,
      e,
      guards: [...this.guards],
      loops: [...this.loopStack],
      occurrence: occurrenceKey(this.callChain, statement),
      location: this.location(statement),
      text: this.checkText(statement),
      via: this.callChain.map((call) => `${call.identifier.name}()`),
    });
  }

  private recordReturn(s: ReturnNode): void {
    if (!this.returnState) return;
    this.returnState.values = s.expressions.map((e) => this.evaluate(e));
    if (this.guards.length > this.returnState.guardBase) this.returnState.insideBranch = true;
  }

  // Both sides run under the condition and its negation; variables that differ become ite values. A side that a
  // constant condition rules out is registered as unreachable.
  private executeBranch(s: BranchNode): bigint {
    const condition = this.evaluate(s.condition);
    // a condition computed while running out of budget is neither folded nor used as a guard
    if (this.exhausted) {
      this.skip(s.ifBlock, 'notAnalysed', BUDGET_EXCEEDED);
      if (s.elseBlock) this.skip(s.elseBlock, 'notAnalysed', BUDGET_EXCEEDED);
      return 1n;
    }
    const known = concreteBool(condition);
    if (known !== undefined) {
      const skippedBlock = known ? s.elseBlock : s.ifBlock;
      if (skippedBlock) this.skip(skippedBlock, 'unreachable', `the condition ${this.text(s.condition)} is always ${known}`);
      return this.executeBlock(known ? s.ifBlock : s.elseBlock);
    }
    const before = this.snapshot();
    const thenPaths = this.underGuard(condition, () => this.executeBlock(s.ifBlock));
    const afterThen = this.scopes;
    this.scopes = before.map((scope) => new Map(scope));
    const elsePaths = this.underGuard(negate(condition), () => this.executeBlock(s.elseBlock));
    const afterElse = this.scopes;
    const inHelper = this.callChain.length > 0;
    this.scopes = before.map((scope, i) => mergeScope(scope, afterThen[i], afterElse[i], condition, inHelper));
    return thenPaths + elsePaths;
  }

  underGuard(guard: SymValue, run: () => bigint): bigint {
    this.guards.push(guard);
    const paths = run();
    this.guards.pop();
    return paths;
  }

  // ------------------------------------------------------------ expressions

  evaluate(node: ExpressionNode): SymValue {
    // the symbol table replaces a global constant reference by a literal that points back at the constant
    if (node instanceof LiteralNode && node.constant) {
      return { t: 'const', name: node.constant.name, val: evaluateLiteral(node) ?? opaque(node.constant.name, 'constant') };
    }
    return evaluateLiteral(node) ?? this.evaluateNode(node);
  }

  private evaluateNode(node: ExpressionNode): SymValue {
    if (node instanceof IdentifierNode) return this.evaluateIdentifier(node);
    if (node instanceof NullaryOpNode) {
      return node.operator === NullaryOperator.INPUT_INDEX ? { t: 'activeIndex' } : { t: 'nullary', op: node.operator };
    }
    if (node instanceof UnaryOpNode) return this.evaluateUnary(node);
    if (node instanceof BinaryOpNode) {
      if (node.operator === '.split') return { t: 'splitTuple', e: this.evaluate(node.left), at: this.evaluate(node.right) };
      return binary(node.operator, this.evaluate(node.left), this.evaluate(node.right));
    }
    if (node instanceof TupleIndexOpNode) return tupleElement(this.evaluate(node.tuple), node.index, this.text(node));
    if (node instanceof SliceNode) {
      return capSize({
        t: 'slice',
        e: this.evaluate(node.element),
        s: this.evaluate(node.start),
        end: this.evaluate(node.end),
      });
    }
    if (node instanceof CastNode) {
      const from = String(node.expression.type);
      return capSize({ t: 'cast', type: String(node.type), from, e: this.evaluate(node.expression), unsafe: node.isUnsafe });
    }
    if (node instanceof FunctionCallNode) return this.evaluateCall(node);
    if (node instanceof InstantiationNode) {
      return capSize({ t: 'new', cls: node.identifier.name, args: node.parameters.map((p) => this.evaluate(p)) });
    }
    if (node instanceof ArrayNode) return capSize({ t: 'array', els: node.elements.map((e) => this.evaluate(e)) });
    this.skip(node, 'notAnalysed', `unsupported expression ${node.constructor.name}`);
    return opaque(this.text(node), `unsupported expression ${node.constructor.name}`);
  }

  private evaluateUnary(node: UnaryOpNode): SymValue {
    const introspection = INTROSPECTION[node.operator];
    if (introspection)
      return { t: 'intro', io: introspection[0], field: introspection[1], idx: this.evaluate(node.expression) };
    return unary(node.operator, this.evaluate(node.expression));
  }

  private evaluateIdentifier(node: IdentifierNode): SymValue {
    const bound = this.lookup(node.name);
    if (bound !== undefined) return bound;
    const definition = node.symbol?.definition;
    if (definition instanceof ConstantDefinitionNode) {
      return { t: 'const', name: definition.name, val: this.evaluate(definition.value) };
    }
    return opaque(node.name, 'unresolved identifier');
  }

  private evaluateCall(node: FunctionCallNode): SymValue {
    const definition = node.identifier.symbol?.definition;
    const args = node.parameters.map((p) => this.evaluate(p));
    if (definition instanceof FunctionDefinitionNode) return this.inline(definition, args, node);
    return capSize({ t: 'call', fn: node.identifier.name, args });
  }

  // A helper function runs in a fresh scope with its parameters bound to the argument values. Its requires become
  // facts of the calling function, under the caller's guards; its return value is the call's value. A recursive
  // call, or a call nested deeper than the call-depth limit, is not followed: its checks are registered as not analysed.
  private inline(definition: FunctionDefinitionNode, args: SymValue[], call: FunctionCallNode): SymValue {
    if (this.definitions.includes(definition)) {
      this.skipped.push(this.skippedCall(call, 'recursive call, not followed'));
      return opaque(this.text(call), 'recursive call');
    }
    const chain = [...this.callChain, call];
    const definitions = [...this.definitions, definition];
    if (this.callChain.length >= this.limits.callDepth) {
      const reason = `helper calls nested deeper than ${this.limits.callDepth}`;
      this.skip(definition.body, 'notAnalysed', reason, chain, definitions);
      return opaque(this.text(call), 'call depth limit');
    }
    const saved = {
      scopes: this.scopes,
      source: this.source,
      returnState: this.returnState,
      chain: this.callChain,
      definitions: this.definitions,
    };
    this.callChain = chain;
    this.definitions = definitions;
    this.scopes = [new Map()];
    definition.parameters.forEach((p, i) => this.declare(p.name, args[i]));
    if (definition.sourceFile)
      this.source = { code: this.unit.sources[definition.sourceFile] ?? '', file: definition.sourceFile };
    this.returnState = { insideBranch: false, guardBase: this.guards.length };

    const paths = this.executeBlock(definition.body);
    // a helper that did not run to its end returns a value that is not known
    const result = this.exhausted
      ? opaque(`${definition.name}(...)`, BUDGET_EXCEEDED)
      : returnValue(this.returnState, definition);

    this.scopes = saved.scopes;
    this.source = saved.source;
    this.returnState = saved.returnState;
    this.callChain = saved.chain;
    this.definitions = saved.definitions;
    this.pathsFromCalls *= paths;
    return result;
  }

  private skippedCall(call: FunctionCallNode, reason: string): Skipped {
    const location = this.location(call);
    return {
      occurrence: occurrenceKey(this.callChain, call),
      location,
      text: this.text(call),
      reason,
      status: 'notAnalysed',
      reads: [],
    };
  }
}

// The fields a check not evaluated reads directly (not through a helper it calls, whose checks are registered
// themselves; a value a helper returns is not followed)
function fieldReads(node: Node): FieldRead[] {
  const collector = new FieldReadCollector();
  collector.visit(node);
  return collector.reads;
}

class FieldReadCollector extends AstTraversal {
  reads: FieldRead[] = [];

  visitUnaryOp(node: UnaryOpNode): Node {
    const introspection = INTROSPECTION[node.operator];
    if (introspection) {
      const index = node.expression instanceof IntLiteralNode ? Number(node.expression.value) : null;
      this.reads.push({ io: introspection[0], field: introspection[1], index });
    }
    return super.visitUnaryOp(node);
  }
}

function returnValue(state: { values?: SymValue[]; insideBranch: boolean }, definition: FunctionDefinitionNode): SymValue {
  const name = definition.name;
  // a helper without a return statement: void (used as a statement), or one whose return was not reached
  if (!state.values) return definition.returnTypes?.length ? opaque(`${name}(...)`, 'no return reached') : bool(true);
  if (state.insideBranch) return opaque(`${name}(...) return value`, 'return inside a branch');
  return state.values.length === 1 ? state.values[0] : { t: 'valueTuple', vals: state.values };
}

function evaluateLiteral(node: ExpressionNode): SymValue | undefined {
  if (node instanceof BoolLiteralNode) return bool(node.value);
  if (node instanceof IntLiteralNode) return int(node.value);
  if (node instanceof HexLiteralNode) return bytes(Buffer.from(node.value).toString('hex'));
  if (node instanceof StringLiteralNode) return { t: 'str', v: node.value };
  return undefined;
}

function tupleElement(tuple: SymValue, i: number, text: string): SymValue {
  if (tuple.t === 'splitTuple') return capSize({ t: 'split', e: tuple.e, at: tuple.at, part: i });
  if (tuple.t === 'valueTuple') return tuple.vals[i];
  return opaque(text, 'element of an unknown tuple');
}

function mergeScope(
  before: Map<string, SymValue>,
  afterThen: Map<string, SymValue>,
  afterElse: Map<string, SymValue>,
  condition: SymValue,
  inHelper: boolean,
): Map<string, SymValue> {
  const merged = new Map<string, SymValue>();
  for (const name of before.keys()) {
    const a = afterThen.get(name)!;
    const b = afterElse.get(name)!;
    merged.set(name, a === b ? a : withAlias(ifThenElse(condition, a, b), name, inHelper));
  }
  return merged;
}
