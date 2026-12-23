import {
  AuthenticationErrorCommon,
  AuthenticationInstruction,
  AuthenticationProgramCommon,
  AuthenticationProgramStateCommon,
  authenticationInstructionsAreMalformed,
  binToHex,
  decodeAuthenticationInstructions,
  hexToBin,
  isHex,
} from '@bitauth/libauth';
import {
  Artifact,
  ArtifactPureFunction,
  BytesType,
  Op,
  PrimitiveType,
  PureFunctionFrame,
  PureFunctionReturn,
  decodeBool,
  decodeInt,
  decodeString,
  encodeInt,
  parseType,
  scriptToBytecode,
} from '@cashscript/utils';
import { FunctionArgument, encodeFunctionArgument } from './Argument.js';
import SignatureTemplate from './SignatureTemplate.js';
import { getActiveBytecode, isAuthenticationProgramStackFrame } from './debug-frame.js';
import { isResourceLimitError, isSignatureCheckWithoutVerify } from './debugging.js';
import { DEFAULT_VM_TARGET, VM, createVirtualMachine } from './libauth-template/virtual-machine.js';
import { ArtifactPureFunctions, PureFunctionsToEvalMap } from './types/type-inference.js';

export type PureFunctionSource = Pick<Artifact, 'pureFunctions'>;

export class PureFunctionEvaluationError extends Error {
  constructor(
    public readonly functionName: string,
    public readonly vmError: string,
    public readonly requireMessage?: string,
    public readonly line?: number,
    public readonly frameName?: string,
    public readonly sourceFile?: string,
  ) {
    const location =
      sourceFile !== undefined && line !== undefined
        ? ` at ${sourceFile}:${line}`
        : line !== undefined
          ? ` at line ${line}`
          : sourceFile !== undefined
            ? ` in ${sourceFile}`
            : '';
    const frameContext = frameName && frameName !== functionName ? ` in ${frameName}` : '';
    const detail = requireMessage
      ? `Require statement failed${frameContext}${location}: ${requireMessage}`
      : `Evaluation failed${frameContext}${location}: ${vmError}`;
    super(`Pure function '${functionName}' failed. ${detail}`);
    this.name = 'PureFunctionEvaluationError';
  }
}

let cachedPureVm: VM | undefined;

const getPureVm = (): VM => {
  cachedPureVm ??= createVirtualMachine(DEFAULT_VM_TARGET, { enforceBudgetLimits: false });
  return cachedPureVm;
};

interface DecodedPureFunctionBytecode {
  bytecode: string;
  lockingBytecode: Uint8Array;
  lockingInstructions: AuthenticationInstruction[];
}

const decodedPureBytecodeCache = new WeakMap<ArtifactPureFunction, DecodedPureFunctionBytecode>();

function getDecodedPureFunctionBytecode(pureFn: ArtifactPureFunction): DecodedPureFunctionBytecode {
  const { bytecode } = pureFn;
  const cached = decodedPureBytecodeCache.get(pureFn);
  if (cached && cached.bytecode === bytecode) {
    return cached;
  }

  if (typeof bytecode !== 'string' || !isHex(bytecode)) {
    throw new PureFunctionEvaluationError(pureFn.name, `Invalid hex bytecode for pure function '${pureFn.name}'`);
  }

  const lockingBytecode = hexToBin(bytecode);
  const lockingInstructions = decodeAuthenticationInstructions(lockingBytecode);
  if (authenticationInstructionsAreMalformed(lockingInstructions)) {
    throw new PureFunctionEvaluationError(pureFn.name, AuthenticationErrorCommon.malformedLockingBytecode);
  }

  const entry: DecodedPureFunctionBytecode = { bytecode, lockingBytecode, lockingInstructions };
  decodedPureBytecodeCache.set(pureFn, entry);
  return entry;
}

type EvalMapOf<TSource extends PureFunctionSource> = PureFunctionsToEvalMap<ArtifactPureFunctions<TSource>>;
type EvalFnParams<T> = T extends (...args: infer P) => any ? P : readonly FunctionArgument[];
type EvalFnReturn<T> = T extends (...args: any[]) => infer R ? R : unknown;

/**
 * Evaluate a compiled CashScript pure function locally on the BCH-2026 CashVM without building or
 * verifying a full transaction.
 *
 * Only the operation cost limit of the largest possible input is enforced here, so an expensive call can succeed off-chain
 * and still fail on-chain. Use `getPureFunctionOperationCost` to find out how much a call costs.
 *
 * Accepts any artifact or library object carrying `pureFunctions`.
 */
export function evalPureFunction<TSource extends PureFunctionSource, TName extends keyof EvalMapOf<TSource> & string>(
  source: TSource,
  functionName: TName,
  ...args: [] extends EvalFnParams<EvalMapOf<TSource>[TName]>
    ? [args?: EvalFnParams<EvalMapOf<TSource>[TName]>]
    : [args: EvalFnParams<EvalMapOf<TSource>[TName]>]
): EvalFnReturn<EvalMapOf<TSource>[TName]>;
export function evalPureFunction(
  source: PureFunctionSource,
  pureFn: ArtifactPureFunction,
  args?: readonly FunctionArgument[],
): unknown;
export function evalPureFunction(
  source: PureFunctionSource,
  functionOrName: string | ArtifactPureFunction,
  args: readonly FunctionArgument[] = [],
): unknown {
  return runPureFunction(source, functionOrName, args).result;
}

/**
 * Evaluate a pure function and return the operation cost of the evaluation, to compare with the budget of an on-chain input.
 *
 * The cost includes pushing the arguments, but not the contract code around the function call.
 */
export function getPureFunctionOperationCost(
  source: PureFunctionSource,
  functionOrName: string | ArtifactPureFunction,
  args: readonly FunctionArgument[] = [],
): number {
  return runPureFunction(source, functionOrName, args).operationCost;
}

function runPureFunction(
  source: PureFunctionSource,
  functionOrName: string | ArtifactPureFunction,
  args: readonly FunctionArgument[],
): { result: unknown; operationCost: number } {
  const pureFn = resolvePureFunction(source, functionOrName);

  if (args.length !== pureFn.inputs.length) {
    const expectedTypes = pureFn.inputs.map((input) => input.type).join(', ');
    throw new Error(
      `Incorrect number of arguments passed to pure function ${pureFn.name}. Expected ${pureFn.inputs.length} arguments (${expectedTypes}) but got ${args.length}`,
    );
  }

  const encodedArgs = args.map((arg, index) => {
    if (arg instanceof SignatureTemplate) {
      throw new Error(
        `Cannot use SignatureTemplate for parameter '${pureFn.inputs[index].name}' in pure function '${pureFn.name}'`,
      );
    }
    return encodeFunctionArgument(arg, pureFn.inputs[index].type) as Uint8Array;
  });

  const { lockingBytecode, lockingInstructions } = getDecodedPureFunctionBytecode(pureFn);

  // Global functions expect inputs[0] deepest on the stack and inputs[N-1] on top,
  // which matches pushing encodedArgs left-to-right in the unlocking script.
  const unlockingBytecode = scriptToBytecode(encodedArgs);
  const unlockingInstructions = decodeAuthenticationInstructions(unlockingBytecode);
  const program = createDummyProgram(unlockingBytecode, lockingBytecode);
  const vm = getPureVm();

  const unlockingResult = vm.stateEvaluate({
    ...(vm.stateInitialize(program) as AuthenticationProgramStateCommon),
    instructions: unlockingInstructions,
    program,
    stack: [],
  });

  if (unlockingResult.error !== undefined) {
    throw new PureFunctionEvaluationError(pureFn.name, unlockingResult.error);
  }

  const lockingResult = vm.stateEvaluate({
    ...(vm.stateInitialize(program) as AuthenticationProgramStateCommon),
    instructions: lockingInstructions,
    metrics: unlockingResult.metrics,
    program,
    stack: unlockingResult.stack,
  });

  if (lockingResult.error !== undefined) {
    throw buildEvaluationError(pureFn, lockingResult, lockingInstructions);
  }

  if (lockingResult.controlStack.length !== 0) {
    throw new PureFunctionEvaluationError(
      pureFn.name,
      `Evaluation completed with non-empty control stack (depth ${lockingResult.controlStack.length})`,
    );
  }

  if (lockingResult.stack.length !== pureFn.returns.length) {
    throw new PureFunctionEvaluationError(
      pureFn.name,
      `Expected ${pureFn.returns.length} return value(s) on stack, got ${lockingResult.stack.length}`,
    );
  }

  // Return values sit with returns[0] deepest (stack[0]) and returns[M-1] on top (stack[M-1]).
  const decoded = pureFn.returns.map((ret, index) => decodeReturnValue(pureFn.name, lockingResult.stack[index], ret));

  const result = decoded.length > 1 ? decoded : decoded[0];
  return { result, operationCost: lockingResult.metrics.operationCost };
}

/**
 * Create a map of callable off-chain evaluators for every entry in `source.pureFunctions`.
 */
export function createPureEvaluator<TSource extends PureFunctionSource>(
  source: TSource,
): PureFunctionsToEvalMap<ArtifactPureFunctions<TSource>> {
  const evaluator: Record<string, (...args: FunctionArgument[]) => unknown> = Object.create(null);
  for (const pureFn of source.pureFunctions ?? []) {
    evaluator[pureFn.name] = (...args: FunctionArgument[]) => evalPureFunction(source, pureFn, args);
  }
  return evaluator as PureFunctionsToEvalMap<ArtifactPureFunctions<TSource>>;
}

function resolvePureFunction(
  source: PureFunctionSource,
  functionOrName: string | ArtifactPureFunction,
): ArtifactPureFunction {
  if (typeof functionOrName !== 'string') return functionOrName;

  const available = source.pureFunctions ?? [];
  const found = available.find((fn) => fn.name === functionOrName);
  if (found) return found;

  if (available.length === 0) {
    throw new Error(
      `Pure function '${functionOrName}' not found: artifact has no exported pureFunctions (compile with exportPureFunctions: true)`,
    );
  }

  throw new Error(
    `Pure function '${functionOrName}' not found in artifact. Available pure functions: ${available.map((fn) => fn.name).join(', ')}`,
  );
}

function createDummyProgram(unlockingBytecode: Uint8Array, lockingBytecode: Uint8Array): AuthenticationProgramCommon {
  return {
    inputIndex: 0,
    sourceOutputs: [{ lockingBytecode, valueSatoshis: 0n }],
    transaction: {
      version: 2,
      locktime: 0,
      inputs: [
        {
          outpointIndex: 0,
          outpointTransactionHash: new Uint8Array(32),
          sequenceNumber: 0xffffffff,
          unlockingBytecode,
        },
      ],
      outputs: [{ lockingBytecode: new Uint8Array(), valueSatoshis: 0n }],
    },
  };
}

function buildEvaluationError(
  pureFn: ArtifactPureFunction,
  state: AuthenticationProgramStateCommon,
  rootInstructions: AuthenticationInstruction[],
): PureFunctionEvaluationError {
  const error = state.error!;
  const topControlItem = state.controlStack.at(-1);
  const isInvokeBoundaryError = state.ip === 0 && isAuthenticationProgramStackFrame(topControlItem);
  const failingStep = isInvokeBoundaryError ? topControlItem : state;
  const failingIp = failingStep.ip - 1;
  const failingInstruction = failingStep.instructions[failingIp];

  const isNullFail = error.includes(AuthenticationErrorCommon.nonNullSignatureFailure);
  const requireIp =
    failingIp + (isNullFail && failingInstruction && isSignatureCheckWithoutVerify(failingInstruction) ? 1 : 0);

  const callerControlStack = isInvokeBoundaryError ? state.controlStack.slice(0, -1) : state.controlStack;
  const matchedFrame = resolveFailingFrame(pureFn, state, failingStep, callerControlStack, rootInstructions);
  const requireStatement = isResourceLimitError(error)
    ? undefined
    : matchedFrame?.requires.find((statement) => statement.ip === requireIp);

  return new PureFunctionEvaluationError(
    pureFn.name,
    error,
    requireStatement?.message,
    requireStatement?.line,
    matchedFrame?.name,
    matchedFrame?.sourceFile,
  );
}

function resolveFailingFrame(
  pureFn: ArtifactPureFunction,
  state: AuthenticationProgramStateCommon,
  failingStep: Pick<AuthenticationProgramStateCommon, 'instructions'>,
  callerControlStack: AuthenticationProgramStateCommon['controlStack'],
  rootInstructions: AuthenticationInstruction[],
): PureFunctionFrame | undefined {
  const frames = pureFn.frames;
  if (!frames || frames.length === 0) return undefined;

  // When the invoked function ID is known from the caller's control frame, trust it authoritatively
  // and never fall through to bytecode matching if that ID is absent from `frames`.
  const invokedId = getInvokedFunctionId(callerControlStack);
  if (invokedId !== undefined) {
    return frames.find((frame) => frame.id === invokedId);
  }

  // Fallback when invokedId cannot be decoded: match the active bytecode against state.functionTable,
  // accepting only a unique match to prevent misattributing identical-body frames.
  const activeBytecode = getActiveBytecode(failingStep.instructions);
  const functionTable = state.functionTable ?? {};
  const matches = frames.filter((frame) => {
    const key = binToHex(encodeInt(BigInt(frame.id)));
    const body = functionTable[key];
    return body !== undefined && binToHex(body) === activeBytecode;
  });
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) return undefined;

  // Final fallback for direct (non-OP_DEFINE) single-frame pure bytecode
  if (Object.keys(functionTable).length === 0 && frames.length === 1 && failingStep.instructions === rootInstructions) {
    return frames[0];
  }

  return undefined;
}

function getInvokedFunctionId(controlStack: AuthenticationProgramStateCommon['controlStack']): number | undefined {
  for (let i = controlStack.length - 1; i >= 0; i -= 1) {
    const entry = controlStack[i];
    if (!isAuthenticationProgramStackFrame(entry)) continue;

    const invokeInstruction = entry.instructions[entry.ip - 1];
    const idInstruction = entry.instructions[entry.ip - 2];
    if (invokeInstruction?.opcode !== Op.OP_INVOKE || !idInstruction) return undefined;

    return decodePushedInt(idInstruction);
  }

  return undefined;
}

function decodePushedInt(instruction: AuthenticationInstruction): number | undefined {
  if (instruction.opcode === Op.OP_0) return 0;
  if (instruction.opcode >= Op.OP_1 && instruction.opcode <= Op.OP_16) {
    return instruction.opcode - Op.OP_1 + 1;
  }
  if ('data' in instruction) {
    try {
      return Number(decodeInt(instruction.data));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function decodeReturnValue(functionName: string, item: Uint8Array, ret: PureFunctionReturn): unknown {
  const type = parseType(ret.type);
  if (type === PrimitiveType.INT) {
    try {
      return decodeInt(item);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new PureFunctionEvaluationError(functionName, `Failed to decode int return value: ${reason}`);
    }
  }

  if (type === PrimitiveType.BOOL) return decodeBool(item);
  if (type === PrimitiveType.STRING) return decodeString(item);

  if (type instanceof BytesType) {
    if (type.bound !== undefined && item.byteLength !== type.bound) {
      throw new PureFunctionEvaluationError(
        functionName,
        `Return value for type '${ret.type}' requires exactly ${type.bound} bytes, got ${item.byteLength}`,
      );
    }
    return item.slice();
  }

  if (type === PrimitiveType.PUBKEY || type === PrimitiveType.SIG || type === PrimitiveType.DATASIG) {
    return item.slice();
  }

  throw new Error(`Unsupported pure function return type '${ret.type}'`);
}
