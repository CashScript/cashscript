import { hexToBin } from '@bitauth/libauth';
import {
  BytesType,
  encodeBool,
  encodeInt,
  encodeNullDataPushOpcode,
  encodeNullDataScript,
  encodeString,
  InlineRange,
  LogEntry,
  Op,
  PrimitiveType,
  ProofObligation,
  RequireStatement,
  SourceTagKind,
  StackItem,
  TupleType,
} from '@cashscript/utils';
import {
  ArrayNode,
  AssignNode,
  BinaryOpNode,
  BlockNode,
  BoolLiteralNode,
  BranchNode,
  CastNode,
  ConsoleParameterNode,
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
  Node,
  NullaryOpNode,
  ParameterNode,
  RequireNode,
  SliceNode,
  StringLiteralNode,
  TimeOpNode,
  TupleAssignmentNode,
  TupleIndexOpNode,
  UnaryOpNode,
  VariableDefinitionNode,
  WhileNode,
} from '../ast/AST.js';
import AstTraversal from '../ast/AstTraversal.js';
import { Class, GlobalFunction } from '../ast/Globals.js';
import type { InternalCompilerOptions } from '../compiler.js';
import { getCompileTimeBytes, isNumericType } from '../utils.js';
import ScriptEmitter from './ScriptEmitter.js';
import { compileBinaryOp, compileCast, compileNullaryOp, compileTimeOp, compileUnaryOp, end, start } from './utils.js';

export interface CompilerInlineRange extends InlineRange {
  line: number;
}

export default class GenerateTargetTraversal extends AstTraversal {
  consoleLogs: LogEntry[] = [];
  requires: RequireStatement[] = [];
  inlineRanges: CompilerInlineRange[] = [];
  proofObligations: ProofObligation[] = [];

  private finalStackUsage: Record<string, StackItem> = {};
  private scopeDepth = 0;
  private currentFunction: FunctionDefinitionNode;

  constructor(
    private compilerOptions: InternalCompilerOptions,
    private emitter: ScriptEmitter,
  ) {
    super();
  }

  compileGlobalFunction(node: FunctionDefinitionNode): void {
    this.currentFunction = node;
    this.finalStackUsage = {};

    // Seed the stack with parameters in reverse order so the last parameter is on top
    // (similar to how builtin functions work)
    for (let i = node.parameters.length - 1; i >= 0; i -= 1) {
      this.visit(node.parameters[i]);
    }
    this.dropUnusedParameters(node.parameters);

    this.visit(node.body);

    const returnCount = node.returnTypes?.length ?? 0;
    this.cleanStack(node.body, returnCount);
    this.emitter.assertFinalState(returnCount);
  }

  visitContract(node: ContractNode): Node {
    node.parameters = this.visitList(node.parameters) as ParameterNode[];
    this.dropUnusedParameters(node.parameters);

    if (node.functions.length === 1) {
      node.functions = this.visitList(node.functions) as FunctionDefinitionNode[];
    } else {
      // Multi-function contracts receive a function-index selector below the constructor parameters
      // (parenthesised so it can never collide with a user-defined CashScript identifier)
      const FUNCTION_SELECTOR = '(selector)';
      this.emitter.pushToBottom(FUNCTION_SELECTOR);
      node.functions = node.functions.map((f, i) => {
        const isLastFunction = i === node.functions.length - 1;

        if (isLastFunction) {
          this.emitter.roll(FUNCTION_SELECTOR, start(f));
        } else {
          this.emitter.pick(FUNCTION_SELECTOR, start(f));
        }

        // All functions are if-else statements, except the final one which is enforced with NUMEQUALVERIFY
        this.emitter.emit([encodeInt(BigInt(i)), Op.OP_NUMEQUAL, isLastFunction ? Op.OP_VERIFY : Op.OP_IF], start(f));

        f = this.visit(f) as FunctionDefinitionNode;

        if (!isLastFunction) {
          this.emitter.emit(Op.OP_ELSE, end(f));
        }

        return f;
      });

      for (let i = 0; i < node.functions.length - 1; i += 1) {
        this.emitter.emit(Op.OP_ENDIF, end(node));
      }
    }

    this.emitter.assertFinalState(1);
    return node;
  }

  visitFunctionDefinition(node: FunctionDefinitionNode): Node {
    if (node.kind !== FunctionKind.CONTRACT) {
      throw new Error('Internal error: global functions are compiled via compileGlobalFunction');
    }

    this.currentFunction = node;
    this.finalStackUsage = {};

    node.parameters = this.visitList(node.parameters) as ParameterNode[];
    this.dropUnusedParameters(node.parameters);

    if (this.compilerOptions.enforceFunctionParameterTypes) {
      this.enforceFunctionParameterTypes(node);
    }

    node.body = this.visit(node.body) as BlockNode;

    this.removeFinalVerifyFromFunction(node.body);
    this.cleanStack(node.body);

    return node;
  }

  private removeFinalVerifyFromFunction(functionBodyNode: Node): void {
    // After EnsureFinalRequireTraversal, we know that the final opcodes are either
    // "OP_VERIFY", "OP_CHECK{LOCKTIME|SEQUENCE}VERIFY OP_DROP", "OP_ENDIF" or "OP_UNTIL".
    // If the final op is OP_VERIFY and the stack size is less than 4 we remove it from the script:
    // it is more efficient to use 2DROP rather than NIP if >= 4 elements are left
    // (e.g. 2DROP 2DROP 1 < NIP NIP NIP NIP).
    if (this.emitter.lastOp === Op.OP_VERIFY && this.emitter.stackDepth < 4) {
      this.emitter.stripTrailingVerify();
    } else {
      // At this point there is no verification value left on the stack:
      //  - scoped stack is cleared inside block ended by OP_ENDIF or OP_UNTIL
      //  - OP_CHECK{LOCKTIME|SEQUENCE}VERIFY OP_DROP does not leave a verification value
      //  - OP_VERIFY does not leave a verification value
      // so we add OP_1 to the script (indicating success)
      this.emitter.emit(Op.OP_1, end(functionBodyNode));
    }
  }

  // Keep only the top `keepCount` values (a contract function's verification value, or a global
  // function's return values), dropping everything below them while preserving their order.
  private cleanStack(functionBodyNode: Node, keepCount: number = 1): void {
    this.emitter.dropBelowTop(keepCount, this.emitter.stackDepth - keepCount, end(functionBodyNode));
  }

  private dropUnusedParameters(parameters: ParameterNode[]): void {
    parameters
      .filter((parameter) => parameter.symbol!.isUnused())
      .sort((a, b) => this.emitter.getStackIndex(a.name) - this.emitter.getStackIndex(b.name))
      .forEach((parameter) => this.emitter.dropByName(parameter.name, start(parameter)));
  }

  private enforceFunctionParameterTypes(node: FunctionDefinitionNode): void {
    node.parameters.forEach((parameter) => this.enforceFunctionParameterType(parameter));
  }

  private enforceFunctionParameterType(node: ParameterNode): void {
    if (!this.shouldEnforceFunctionParameterType(node)) return;

    // These checks are compiler-injected (no user source); tag them so the debug reconstruction
    // gives them their own annotation line positioned by bytecode order.
    this.emitter.tagged(SourceTagKind.PARAMETER_VALIDATION, () => {
      this.emitter.roll(node.name, start(node));

      // For booleans, force-convert to a boolean using OP_0NOTEQUAL
      if (node.type === PrimitiveType.BOOL) {
        this.emitter.emit(Op.OP_0NOTEQUAL, start(node));
      }

      // For bounded bytes, *check* that it is the correct size using OP_SIZE and OP_EQUALVERIFY
      if (node.type instanceof BytesType && node.type.bound !== undefined) {
        this.emitter.emit([Op.OP_SIZE, encodeInt(BigInt(node.type.bound)), Op.OP_EQUALVERIFY], start(node));
      }

      this.emitter.nameTop(node.name);
    });
  }

  private shouldEnforceFunctionParameterType(node: ParameterNode): boolean {
    if (node.symbol!.isUnused()) return false;
    if (node.type === PrimitiveType.BOOL) return true;
    if (node.type instanceof BytesType && node.type.bound !== undefined) return true;

    // int parameters are deliberately not enforced: every numeric operation already fails on a value that is not a
    // valid VM number. Only an int that is never used numerically (e.g. only in `bytes(x)`) can hold other values,
    // which is too niche to justify adding a check to every contract with int parameters.
    return false;
  }

  visitParameter(node: ParameterNode): Node {
    // Parameters are already on the stack when a contract or function begins executing
    this.emitter.pushToBottom(node.name);
    return node;
  }

  visitVariableDefinition(node: VariableDefinitionNode): Node {
    node.expression = this.visit(node.expression);

    if (node.symbol!.isUnused()) {
      this.emitter.emit(Op.OP_DROP, end(node));
    } else {
      this.emitter.nameTop(node.name);
    }

    return node;
  }

  visitTupleAssignment(node: TupleAssignmentNode): Node {
    node.tuple = this.visit(node.tuple);

    // Outside of a loop/branch, a reassignment is just a rename (the old value stays on the stack)
    const scopedReassign = this.scopeDepth > 0 && node.targets.some((target) => target.isReassignment);
    if (!scopedReassign) {
      node.targets
        .filter((target) => target.isReassignment)
        .forEach((target) => this.emitter.anonymise(target.identifier.name));
      this.emitter.nameTopMultiple(node.targets.map((target) => target.identifier.name));
      this.dropUnusedTupleTargets(node);
      return node;
    }

    let parkedCount = 0;
    for (const target of [...node.targets].reverse()) {
      // Unused variables are never added to the stack, so their defined or re-assigned value is dropped
      if (target.identifier.symbol!.isUnused()) {
        this.emitter.emit(Op.OP_DROP, end(node));
      } else if (target.isReassignment) {
        this.emitter.replace(target.identifier.name, end(node));
      } else {
        this.emitter.nameTop(target.identifier.name);
        this.emitter.emit(Op.OP_TOALTSTACK, end(node));
        parkedCount += 1;
      }
    }

    for (let i = 0; i < parkedCount; i += 1) {
      this.emitter.emit(Op.OP_FROMALTSTACK, end(node));
    }

    return node;
  }

  private dropUnusedTupleTargets(node: TupleAssignmentNode): void {
    node.targets
      .filter((target) => target.identifier.symbol!.isUnused())
      .sort((a, b) => this.emitter.getStackIndex(a.identifier.name) - this.emitter.getStackIndex(b.identifier.name))
      .forEach((target) => this.emitter.dropByName(target.identifier.name, end(node)));
  }

  visitAssign(node: AssignNode): Node {
    node.expression = this.visit(node.expression);

    // An unused variable never gets added to the stack, so the assigned value is dropped as well
    if (node.identifier.symbol!.isUnused()) {
      this.emitter.emit(Op.OP_DROP, end(node));
      return node;
    }

    if (this.scopeDepth > 0) {
      this.emitter.replace(node.identifier.name, end(node));
    } else {
      this.emitter.anonymise(node.identifier.name);
      this.emitter.nameTop(node.identifier.name);
    }

    return node;
  }

  visitTimeOp(node: TimeOpNode): Node {
    const emitTimeOp = (): void => {
      node.expression = this.visit(node.expression);
      this.emitter.emit(compileTimeOp(node.timeOp), end(node));

      this.requires.push({
        // Subtract 1 from the IP so the error matches OP_CHECK{LOCKTIME|SEQUENCE}VERIFY rather than OP_DROP
        ip: this.emitter.lastIp - 1,
        line: node.location.start.line,
        message: node.message,
      });
    };

    // The auto-injected tx.locktime guard is emitted after the parameter prologue but has no
    // user source; tag it so the debug reconstruction positions it by bytecode order.
    if (node.isGuard) {
      this.emitter.tagged(SourceTagKind.LOCKTIME_GUARD, emitTimeOp);
    } else {
      emitTimeOp();
    }

    return node;
  }

  visitRequire(node: RequireNode): Node {
    node.expression = this.visit(node.expression);
    this.emitter.emit(Op.OP_VERIFY, end(node));

    this.requires.push({
      ip: this.emitter.lastIp,
      line: node.location.start.line,
      message: node.message,
    });

    return node;
  }

  visitConsoleStatement(node: ConsoleStatementNode): Node {
    // Log the state of the stack *after* the most recent instruction has been executed
    const ip = this.emitter.nextIp;
    const { line } = node.location.start;

    const data = node.parameters.map((parameter: ConsoleParameterNode) => {
      if (parameter instanceof IdentifierNode) {
        const symbol = parameter.symbol!;

        // If the variable is not on the stack, then we add the final stack usage to the console log
        const stackIndex = this.emitter.getStackIndex(parameter.name, true);
        if (stackIndex === -1) {
          if (!this.finalStackUsage[parameter.name]) {
            throw new Error(`Expected variable '${parameter.name}' does not exist on the stack or in final stack usage`);
          }
          return this.finalStackUsage[parameter.name];
        }

        // If the variable is on the stack, we add the stack index and type to the console log
        const type = symbol.type.toString();
        return { stackIndex, type, ip };
      }

      return parameter.toString();
    });

    this.consoleLogs.push({ ip, line, data });
    return node;
  }

  visitBranch(node: BranchNode): Node {
    node.condition = this.visit(node.condition);

    this.withScopeDepth(() => {
      this.emitter.emit(Op.OP_IF, start(node.ifBlock));
      this.emitter.scoped(end(node.ifBlock), () => {
        node.ifBlock = this.visit(node.ifBlock);
      });

      const { elseBlock } = node;
      if (elseBlock) {
        this.emitter.emit(Op.OP_ELSE, start(elseBlock));
        this.emitter.scoped(end(elseBlock), () => {
          node.elseBlock = this.visit(elseBlock);
        });
      }

      this.emitter.emit(Op.OP_ENDIF, end(node.elseBlock ?? node.ifBlock));
    });

    return node;
  }

  visitDoWhile(node: DoWhileNode): Node {
    this.withScopeDepth(() => {
      this.emitter.emit(Op.OP_BEGIN, start(node));

      this.emitter.scoped(end(node.block), () => {
        node.block = this.visit(node.block);
      });

      node.condition = this.visit(node.condition);
      this.emitter.emit([Op.OP_NOT, Op.OP_UNTIL], end(node));
    });

    return node;
  }

  visitWhile(node: WhileNode): Node {
    this.emitWhileLoop(node, () => {
      node.block = this.visit(node.block) as BlockNode;
    });

    return node;
  }

  visitFor(node: ForNode): Node {
    this.emitter.scoped(end(node), () => {
      // If the init is a re-assignment, run it at scopeDepth + 1 so the stack value gets replaced in-place
      if (node.init instanceof AssignNode) {
        this.withScopeDepth(() => {
          node.init = this.visit(node.init) as AssignNode;
        });
      } else {
        node.init = this.visit(node.init) as VariableDefinitionNode;
      }

      this.emitWhileLoop(node, () => {
        node.block = this.visit(node.block) as BlockNode;
        this.emitter.tagged(SourceTagKind.FOR_UPDATE, () => {
          node.update = this.visit(node.update) as AssignNode;
        });
      });
    });

    return node;
  }

  private emitWhileLoop(node: WhileNode | ForNode, emitBody: () => void): void {
    this.withScopeDepth(() => {
      this.emitter.emit(Op.OP_BEGIN, start(node));

      node.condition = this.visit(node.condition);
      this.emitter.emit([Op.OP_DUP, Op.OP_TOALTSTACK], end(node.condition));

      this.emitter.emit(Op.OP_IF, start(node.block));
      this.emitter.scoped(end(node.block), emitBody);

      // Emits the loop-back epilogue shared by while- and for-loops: OP_ENDIF closes the body branch,
      // then OP_FROMALTSTACK OP_NOT OP_UNTIL re-checks the saved condition and jumps back. These are
      // compiler-injected and map to the closing brace; tag them so the debug reconstruction renders a
      // ">>> loop condition check" annotation line (and the following loop-variable cleanup) before the brace.
      this.emitter.tagged(SourceTagKind.LOOP_CONDITION, () => {
        this.emitter.emit([Op.OP_ENDIF, Op.OP_FROMALTSTACK], end(node.block));
        this.emitter.emit([Op.OP_NOT, Op.OP_UNTIL], end(node));
      });
    });
  }

  private withScopeDepth(fn: () => void): void {
    this.scopeDepth += 1;
    try {
      fn();
    } finally {
      this.scopeDepth -= 1;
    }
  }

  visitCast(node: CastNode): Node {
    node.expression = this.visit(node.expression);
    this.emitter.emit(compileCast(node.expression.type as PrimitiveType, node.type, node.isUnsafe), end(node));
    if (node.proofObligation) {
      this.proofObligations.push({ ip: this.emitter.nextIp, stackIndex: 0, ...node.proofObligation });
    }
    return node;
  }

  visitFunctionCall(node: FunctionCallNode): Node {
    if (node.identifier.name === GlobalFunction.CHECKMULTISIG) {
      return this.visitMultiSig(node);
    }

    const symbol = node.identifier.symbol!;
    node.parameters = this.visitList(node.parameters);

    const startIp = this.emitter.nextIp;
    // The call leaves one value per declared return type (none for a void function); a multi-return
    // function's values (a TupleType) are subsequently bound by visitTupleAssignment.
    const returnValueCount =
      symbol.type === PrimitiveType.VOID ? 0 : symbol.type instanceof TupleType ? symbol.type.elementTypes.length : 1;

    this.emitter.emitOpaque(symbol.bytecode!, end(node), {
      pops: node.parameters.length,
      pushes: returnValueCount,
    });

    if (symbol.inlinedFrame) {
      this.inlineRanges.push({
        startIp,
        endIp: this.emitter.lastIp,
        frame: symbol.inlinedFrame,
        line: node.location.start.line,
      });
    }

    return node;
  }

  visitMultiSig(node: FunctionCallNode): Node {
    this.emitter.emit(encodeBool(false), start(node));
    node.parameters = this.visitList(node.parameters);

    const sigs = node.parameters[0] as ArrayNode;
    const pks = node.parameters[1] as ArrayNode;
    this.emitter.emitOpaque([Op.OP_CHECKMULTISIG], end(node), {
      pops: sigs.elements.length + pks.elements.length + 3,
      pushes: 1,
    });

    return node;
  }

  visitInstantiation(node: InstantiationNode): Node {
    const className = node.identifier.name as Class;
    const LOCKING_BYTECODE_TEMPLATES: Partial<Record<Class, { prefix: string; suffix: string }>> = {
      [Class.LOCKING_BYTECODE_P2PKH]: { prefix: '76a914', suffix: '88ac' }, // OP_DUP OP_HASH160 OP_PUSH<20> <pkh> OP_EQUALVERIFY OP_CHECKSIG
      [Class.LOCKING_BYTECODE_P2SH20]: { prefix: 'a914', suffix: '87' }, // OP_HASH160 OP_PUSH<20> <script hash> OP_EQUAL
      [Class.LOCKING_BYTECODE_P2SH32]: { prefix: 'aa20', suffix: '87' }, // OP_HASH256 OP_PUSH<32> <script hash> OP_EQUAL
    };
    const template = LOCKING_BYTECODE_TEMPLATES[className];

    if (template) {
      this.emitter.emit(hexToBin(template.prefix), start(node));
      this.visit(node.parameters[0]);
      this.emitter.emit([Op.OP_CAT, hexToBin(template.suffix), Op.OP_CAT], end(node));
      return node;
    }

    if (className === Class.LOCKING_BYTECODE_NULLDATA) {
      // Total script = OP_RETURN (<push opcode> <chunk>)+
      this.emitter.emit(hexToBin('6a'), start(node));
      const { elements } = node.parameters[0] as ArrayNode;
      elements.forEach((element) => this.emitNullDataChunk(element));
      return node;
    }

    throw new Error(`Internal error: unknown class '${className}'`);
  }

  // Appends <push opcode> <chunk> to the OP_RETURN script on top of the stack. The push opcode has to match
  // encodeNullDataScript(): OP_PUSHBYTES_N for 1-75 bytes, and OP_PUSHDATA1 N for 0 or 76-255 bytes
  private emitNullDataChunk(element: ExpressionNode): void {
    // Chunks with a value known at compile time are pushed together with their push opcode
    // (encodeNullDataScript() without an OP_RETURN encodes just the chunk, exactly like the SDK does)
    const compileTimeValue = getCompileTimeBytes(element);
    if (compileTimeValue !== undefined) {
      this.emitter.emit(encodeNullDataScript([compileTimeValue]), start(element));
      this.emitter.emit(Op.OP_CAT, end(element));
      return;
    }

    // Chunks with a length known at compile time (e.g. bytes20) are preceded by a constant push opcode
    if (element.type instanceof BytesType && element.type.bound !== undefined) {
      this.emitter.emit(encodeNullDataPushOpcode(element.type.bound), start(element));
      this.visit(element);
      this.emitter.emit([Op.OP_CAT, Op.OP_CAT], end(element));
      return;
    }

    // Otherwise the push opcode is computed from the chunk's size at runtime
    this.visit(element);

    // OP_SIZE is a signed VM number, so it is empty for empty elements, and has an extra 0x00 byte for 128-255 bytes.
    // In those cases (and for 76-127 bytes) we convert it to a single byte, and prepend OP_PUSHDATA1. Chunks over 255
    // bytes are not supported, so the size's high byte has to be 0x00 (an OP_0 would be empty and never match it).
    this.emitter.emit(
      [
        Op.OP_SIZE,
        Op.OP_DUP,
        encodeInt(1n),
        encodeInt(76n),
        Op.OP_WITHIN,
        Op.OP_NOTIF,
        encodeInt(2n),
        Op.OP_NUM2BIN,
        encodeInt(1n),
        Op.OP_SPLIT,
        hexToBin('00'),
        Op.OP_EQUALVERIFY,
        hexToBin('4c'),
        Op.OP_SWAP,
        Op.OP_CAT,
        Op.OP_ENDIF,
        // Concat push opcode and chunk to the OP_RETURN script
        Op.OP_SWAP,
        Op.OP_CAT,
        Op.OP_CAT,
      ],
      end(element),
    );
  }

  visitTupleIndexOp(node: TupleIndexOpNode): Node {
    node.tuple = this.visit(node.tuple);

    if (node.index === 0) {
      this.emitter.emit(Op.OP_DROP, end(node));
    } else if (node.index === 1) {
      this.emitter.emit(Op.OP_NIP, end(node));
    }

    return node;
  }

  // element.slice(start, end) is equivalent to element.split(end)[0].split(start)[1]
  visitSlice(node: SliceNode): Node {
    node.element = this.visit(node.element);

    this.visit(node.end);
    this.emitter.emit([Op.OP_SPLIT, Op.OP_DROP], end(node));

    this.visit(node.start);
    this.emitter.emit([Op.OP_SPLIT, Op.OP_NIP], end(node));

    return node;
  }

  visitBinaryOp(node: BinaryOpNode): Node {
    node.left = this.visit(node.left);
    node.right = this.visit(node.right);
    const bothOperandsAreNumeric = isNumericType(node.left.type) && isNumericType(node.right.type);
    this.emitter.emit(compileBinaryOp(node.operator, bothOperandsAreNumeric), end(node));
    return node;
  }

  visitUnaryOp(node: UnaryOpNode): Node {
    node.expression = this.visit(node.expression);
    this.emitter.emit(compileUnaryOp(node.operator), end(node));
    return node;
  }

  visitNullaryOp(node: NullaryOpNode): Node {
    this.emitter.emit(compileNullaryOp(node.operator), start(node));
    return node;
  }

  visitArray(node: ArrayNode): Node {
    node.elements = this.visitList(node.elements);
    this.emitter.emit(encodeInt(BigInt(node.elements.length)), end(node));
    return node;
  }

  visitIdentifier(node: IdentifierNode): Node {
    // If the final use is inside an if-statement or loop, we still OP_PICK it
    // so there is no difference in stack depths between execution paths
    if (this.isOpRoll(node)) {
      const { stackIndex, ip } = this.emitter.roll(node.name, start(node));
      this.finalStackUsage[node.name] = {
        type: node.symbol!.type.toString(),
        stackIndex,
        ip,
      };
    } else {
      this.emitter.pick(node.name, start(node));
    }

    return node;
  }

  private isOpRoll(node: IdentifierNode): boolean {
    return this.currentFunction.opRolls.get(node.name) === node && this.scopeDepth === 0;
  }

  visitBoolLiteral(node: BoolLiteralNode): Node {
    this.emitter.emit(encodeBool(node.value), start(node));
    return node;
  }

  visitIntLiteral(node: IntLiteralNode): Node {
    this.emitter.emit(encodeInt(node.value), start(node));
    return node;
  }

  visitStringLiteral(node: StringLiteralNode): Node {
    this.emitter.emit(encodeString(node.value), start(node));
    return node;
  }

  visitHexLiteral(node: HexLiteralNode): Node {
    this.emitter.emit(node.value, start(node));
    return node;
  }
}
