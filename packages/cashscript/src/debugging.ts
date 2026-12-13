import {
  AuthenticationErrorBch2025Additions,
  AuthenticationErrorCommon,
  AuthenticationInstruction,
  AuthenticationProgramCommon,
  AuthenticationProgramStateCommon,
  TransactionBch,
  binToHex,
  decodeAuthenticationInstructions,
  encodeAuthenticationInstruction,
} from '@bitauth/libauth';
import {
  Artifact,
  LogData,
  LogEntry,
  Op,
  PrimitiveType,
  StackItem,
  asmToBytecode,
  bytecodeToAsm,
  decodeBool,
  decodeInt,
  decodeString,
} from '@cashscript/utils';
import { findLastIndex, toRegExp } from './utils.js';
import { FailedRequireError, FailedTransactionError, FailedTransactionEvaluationError } from './Errors.js';
import { attributeLogEntry, buildCallStack, getActiveBytecode, resolveFrame } from './debug-frame.js';
import { VM } from './libauth-template/virtual-machine.js';
import { isContractUnlocker, LibauthOutput, UnlockableUtxo } from './interfaces.js';

export type DebugResult = AuthenticationProgramStateCommon[];
export type DebugResults = DebugResult[];

// Debugs each input directly against the VM without compiling a libauth template;
// the Bitauth IDE URI is only built lazily when an error is thrown.
export const debugTransaction = (
  transaction: TransactionBch,
  sourceOutputs: LibauthOutput[],
  inputs: UnlockableUtxo[],
  vm: VM,
  getErrorBitauthUri: () => string,
): DebugResults => {
  const results = inputs.map((input, inputIndex) => {
    const artifact = isContractUnlocker(input.unlocker) ? input.unlocker.contract.artifact : undefined;
    const program: AuthenticationProgramCommon = { inputIndex, sourceOutputs, transaction };
    return debugSingleInput(vm, program, artifact, getErrorBitauthUri);
  });

  verifyFullTransaction(vm, transaction, sourceOutputs, getErrorBitauthUri);

  return results;
};

const debugSingleInput = (
  vm: VM,
  program: AuthenticationProgramCommon,
  artifact: Artifact | undefined,
  getErrorBitauthUri: () => string,
): DebugResult => {
  const fullDebugSteps = vm.debug(program);

  // P2SH executions have 3 phases, we only want the last one (locking script execution)
  // https://libauth.org/types/AuthenticationVirtualMachine.html#__type.debug
  // We additionally require an empty control stack: an invoked function body (OP_INVOKE) also starts at
  // ip 0, but always with a saved return frame on the control stack.
  const lockingScriptDebugResult = fullDebugSteps.slice(
    findLastIndex(fullDebugSteps, (state) => state.ip === 0 && state.controlStack.length === 0),
  );

  // The controlStack determines whether the current debug step is in the executed branch
  // It also tracks loop / function usage, but for the purpose of determining whether a step was executed,
  // we only need to check that there are no 'false' items in the control stack.
  // https://libauth.org/types/AuthenticationProgramStateControlStack.html
  // https://github.com/bitjson/bch-loops#control-stack
  const executedDebugSteps = lockingScriptDebugResult.filter((debugStep) =>
    debugStep.controlStack.every((item) => item !== false),
  );

  // P2PKH inputs do not have an artifact, so we skip the console.log handling
  if (artifact) {
    // Try to match each executed debug step to a log entry if it exists. Notes:
    // - inside loops, the same log statement may be executed multiple times in different debug steps
    // - the same ip may be executed by multiple function frames, so they are matched against the active frame's logs.
    // - multiple log statements may exist for the same ip, so we need to handle all of them.
    const executedLogs = executedDebugSteps.flatMap((debugStep, index) => {
      // A step with an error did not complete its instruction, so log entries after it were not reached.
      // Libauth also repeats the final state at the end of the trace, which should only be matched once.
      const previousDebugStep = executedDebugSteps[index - 1];
      const isRepeatedFinalState =
        index === executedDebugSteps.length - 1 &&
        debugStep.ip === previousDebugStep?.ip &&
        debugStep.instructions === previousDebugStep?.instructions;
      if (debugStep.error || isRepeatedFinalState) return [];

      const frame = resolveFrame(artifact, debugStep);
      const logEntries = frame.logs.filter((log) => log.ip === debugStep.ip);
      if (logEntries.length === 0) return [];

      const reversedPriorDebugSteps = executedDebugSteps.slice(0, index + 1).reverse();
      const frameBytecode = getActiveBytecode(debugStep.instructions);

      return logEntries.map((logEntry) => {
        const decodedLogData = logEntry.data.map((dataEntry) =>
          decodeLogDataEntry(dataEntry, reversedPriorDebugSteps, vm, frameBytecode),
        );

        return { ...attributeLogEntry(artifact, frame, logEntry), decodedLogData };
      });
    });

    for (const { logEntry, decodedLogData, sourceName } of executedLogs) {
      logConsoleLogStatement(logEntry, decodedLogData, sourceName, program.inputIndex);
    }
  }

  // Instructions in a branch that is not taken are skipped, but still cost operations, so a resource limit can be reached on
  // one of them. Evaluation stops at the step that raised an error, so that step is kept even if it was skipped.
  const finalDebugStep = lockingScriptDebugResult[lockingScriptDebugResult.length - 1];
  const lastExecutedDebugStep = finalDebugStep?.error ? finalDebugStep : executedDebugSteps[executedDebugSteps.length - 1];

  // If an error is present in the last step, that means a require statement in the middle of the function failed
  if (lastExecutedDebugStep.error) {
    // In Libauth any thrown error gets registered in the instruction that happens right *after* the instruction that
    // caused the error (in other words the OP_VERIFY). We need to decrement the instruction pointer to get the correct
    // failing instruction. When OP_INVOKE triggers a post-operation error (e.g. control stack overflow or op-cost limit),
    // Libauth has already entered the callee at ip 0 with the caller's frame on top of the control stack.
    const topControlItem = lastExecutedDebugStep.controlStack.at(-1);
    const failingStep =
      lastExecutedDebugStep.ip === 0 && typeof topControlItem === 'object' ? topControlItem : lastExecutedDebugStep;

    const failingIp = failingStep.ip - 1;
    const failingInstruction = failingStep.instructions[failingIp];

    // With optimisations, the OP_CHECKSIG and OP_VERIFY instructions are merged into a single opcode (OP_CHECKSIGVERIFY).
    // However, for the final verify, the OP_VERIFY is not present. In most cases, the implicit final VERIFY is checked
    // later in the code. However, for NULLFAIL, the error is thrown in the OP_CHECKSIG opcode, rather than in the
    // implicit final VERIFY. The error message is registered in the next instruction, so we need to increment the
    // instruction pointer to get the correct error message from the require messages in the artifact.
    // Note that we do NOT use this adjusted IP when passing the failing IP into the FailedRequireError.
    const isNullFail = lastExecutedDebugStep.error.includes(AuthenticationErrorCommon.nonNullSignatureFailure);
    const requireStatementIp = failingIp + (isNullFail && isSignatureCheckWithoutVerify(failingInstruction) ? 1 : 0);

    const {
      program: { inputIndex },
      error,
    } = lastExecutedDebugStep;

    // If there is no artifact, this is a P2PKH debug error, error can occur when final CHECKSIG fails with NULLFAIL or when
    // public key does not match pkh in EQUALVERIFY
    // Note: due to P2PKHUnlocker implementation, the CHECKSIG cannot fail in practice, only the EQUALVERIFY can fail
    if (!artifact) {
      throw new FailedTransactionError(error, getErrorBitauthUri());
    }

    const frame = resolveFrame(artifact, failingStep);
    // A resource limit can run out on any instruction, including the one a require statement ends in, so it is never
    // attributed to that require: its condition did not fail, the transaction ran out of budget
    const requireStatement = isResourceLimitError(error)
      ? undefined
      : frame.requires.find((statement) => statement.ip === requireStatementIp);

    if (requireStatement) {
      const callStack = buildCallStack(artifact, lastExecutedDebugStep, frame, requireStatement, failingIp);

      // Note that we use failingIp here rather than requireStatementIp, see comment above
      throw new FailedRequireError(
        artifact,
        failingIp,
        requireStatement,
        inputIndex,
        getErrorBitauthUri(),
        error,
        frame,
        callStack,
      );
    }

    // Note that we use failingIp here rather than requireStatementIp, see comment above
    throw new FailedTransactionEvaluationError(artifact, failingIp, inputIndex, getErrorBitauthUri(), error, frame);
  }

  // Evaluate the final program state to see if it evaluated successfully
  const evaluationResult = vm.stateSuccess(lastExecutedDebugStep);

  // Check if the evaluation failed matches any of the possible failure cases
  if (failedFinalVerify(evaluationResult)) {
    // Only consider steps in the final frame; steps inside OP_INVOKE'd functions have their own instructions and ips
    const finalFrameSteps = executedDebugSteps.filter((step) => step.instructions === lastExecutedDebugStep.instructions);
    const finalExecutedVerifyIp = getFinalExecutedVerifyIp(finalFrameSteps);

    // The final executed verify instruction points to the "implicit" VERIFY that is added at the end of the script.
    // This instruction does not exist in the sourcemap, so we need to decrement the instruction pointer to get the
    // actual final executed statement (which is *not* the require statement, but the evaluation within)
    const sourcemapInstructionPointer = finalExecutedVerifyIp - 1;

    // logDebugSteps(executedDebugSteps, lastExecutedDebugStep.instructions);
    // console.warn('message', finalExecutedVerifyIp);
    // console.warn(artifact.debug?.requires);

    const {
      program: { inputIndex },
    } = lastExecutedDebugStep;

    // If there is no artifact, this is a P2PKH debug error, final verify can only occur when final CHECKSIG failed
    // Note: due to P2PKHUnlocker implementation, this cannot happen in practice
    if (!artifact) {
      throw new FailedTransactionError(evaluationResult, getErrorBitauthUri());
    }

    const frame = resolveFrame(artifact, lastExecutedDebugStep);
    const requireStatement = frame.requires.find((message) => message.ip === finalExecutedVerifyIp);

    if (requireStatement) {
      const callStack = buildCallStack(
        artifact,
        lastExecutedDebugStep,
        frame,
        requireStatement,
        sourcemapInstructionPointer,
      );

      throw new FailedRequireError(
        artifact,
        sourcemapInstructionPointer,
        requireStatement,
        inputIndex,
        getErrorBitauthUri(),
        undefined,
        frame,
        callStack,
      );
    }

    throw new FailedTransactionEvaluationError(
      artifact,
      sourcemapInstructionPointer,
      inputIndex,
      getErrorBitauthUri(),
      evaluationResult,
      frame,
    );
  }

  return fullDebugSteps;
};

const logConsoleLogStatement = (
  log: LogEntry,
  decodedLogData: Array<string | bigint | boolean>,
  sourceName: string,
  inputIndex: number,
): void => {
  console.log(`[Input #${inputIndex}] ${sourceName}:${log.line} ${decodedLogData.join(' ')}`);
};

const decodeLogDataEntry = (
  dataEntry: LogData,
  reversedPriorDebugSteps: AuthenticationProgramStateCommon[],
  vm: VM,
  frameBytecode: string,
): string | bigint | boolean => {
  if (typeof dataEntry === 'string') return dataEntry;

  const dataEntryDebugStep = reversedPriorDebugSteps.find(
    (step) => step.ip === dataEntry.ip && getActiveBytecode(step.instructions) === frameBytecode,
  );

  if (!dataEntryDebugStep) {
    throw new Error(`Should not happen: corresponding data entry debug step not found for entry at ip ${dataEntry.ip}`);
  }

  const transformedDebugStep = applyStackItemTransformations(dataEntry, dataEntryDebugStep, vm);
  return decodeStackItem(dataEntry, transformedDebugStep.stack);
};

const applyStackItemTransformations = (
  element: StackItem,
  debugStep: AuthenticationProgramStateCommon,
  vm: VM,
): AuthenticationProgramStateCommon => {
  if (!element.transformations) return debugStep;

  const transformationsBytecode = asmToBytecode(element.transformations);
  const transformationsAuthenticationInstructions = decodeAuthenticationInstructions(transformationsBytecode);

  const transformationsStartState: AuthenticationProgramStateCommon = {
    alternateStack: [...debugStep.alternateStack],
    controlStack: [],
    ip: 0,
    lastCodeSeparator: -1,
    metrics: {} as any,
    stack: [...debugStep.stack],
    operationCount: 0,
    instructions: transformationsAuthenticationInstructions,
    signedMessages: [],
    program: { ...debugStep.program },
    functionTable: debugStep.functionTable ?? {},
    functionCount: debugStep.functionCount ?? 0,
  };

  const transformationsEndState = vm.stateEvaluate(transformationsStartState);

  return transformationsEndState;
};

const decodeStackItem = (element: StackItem, stack: Uint8Array[]): string | bigint | boolean => {
  // Reversed since stack is in reverse order
  const stackItem = [...stack].reverse()[element.stackIndex];

  if (!stackItem) {
    throw Error(`Stack item at index ${element.stackIndex} not found at instruction pointer ${element.ip}`);
  }

  if (element.type === PrimitiveType.BOOL) return decodeBool(stackItem);
  if (element.type === PrimitiveType.INT) return decodeInt(stackItem);
  if (element.type === PrimitiveType.STRING) return decodeString(stackItem);

  return `0x${binToHex(stackItem)}`;
};

const failedFinalVerify = (evaluationResult: string | true): evaluationResult is string => {
  // true indicates a successful evaluation (so no failed final verify)
  if (evaluationResult === true) return false;

  // If any of the following errors occurred, then the final verify failed - any other messages
  // indicate other kinds of failures
  return toRegExp([
    // TODO: Ask Jason to put these back into an enum and replace with the enum value
    'The CashAssembly internal evaluation completed with an unexpected number of items on the stack (must be exactly 1).', // AuthenticationErrorCommon.requiresCleanStack,
    'The CashAssembly internal evaluation completed with a non-empty control stack.', // AuthenticationErrorCommon.nonEmptyControlStack,
    AuthenticationErrorCommon.unsuccessfulEvaluation,
  ]).test(evaluationResult);
};

const calculateCleanupSize = (instructions: Array<AuthenticationInstruction | undefined>): number => {
  // OP_NIP (or OP_DROP/OP_2DROP in optimised bytecode) is used for cleanup at the end of a function,
  // OP_ENDIF and OP_ELSE are the end of branches. We need to remove all of these to get to the actual last
  // executed instruction of a function
  // Note that in the case where we re-add OP_1 because we cannot optimise the final explicit VERIFY into an implicit one
  // (like when dealing with if-statements, or with CHECKLOCKTIMEVERIFY), it is impossible to run into an implicit final
  // verify failure. That is why OP_1 does not need to be included in the cleanup opcodes.
  // TODO: Perhaps we also do not need to add OP_DROP/OP_2DROP either, because they only occur together with OP_1
  const cleanupOpcodes = [Op.OP_ENDIF, Op.OP_NIP, Op.OP_ELSE, Op.OP_DROP, Op.OP_2DROP];

  let cleanupSize = 0;
  for (const instruction of [...instructions].reverse()) {
    // The instructions array may contain undefined elements for the final executed debug steps that are not
    // technically instructions (e.g. the final *implicit* verify). We still want to get rid of these in the cleanup
    if (!instruction || cleanupOpcodes.includes(instruction.opcode)) {
      cleanupSize++;
    } else {
      break;
    }
  }

  return cleanupSize;
};

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const logDebugSteps = (debugSteps: AuthenticationProgramStateCommon[], instructions: AuthenticationInstruction[]): void => {
  debugSteps.map((step) => {
    const opcode = instructions[step.ip] ? bytecodeToAsm(encodeAuthenticationInstruction(instructions[step.ip])) : 'null';
    console.warn(step.ip, opcode, step.stack, step.error);
  });
};

const getFinalExecutedVerifyIp = (executedDebugSteps: AuthenticationProgramStateCommon[]): number => {
  // Map every executed debug step to its corresponding instruction
  // (note that the last executed step(s) may not have a corresponding instruction and will be `undefined`)
  const executedInstructions = executedDebugSteps.map((step) => step.instructions[step.ip]);

  const finalExecutedDebugStepIndex = executedDebugSteps.length - 1;
  const cleanupSize = calculateCleanupSize(executedInstructions);
  const finalExecutedNonCleanupStep = executedDebugSteps[finalExecutedDebugStepIndex - cleanupSize];

  // The final verify in a function is dropped, so after cleanup, we get the final OP that was executed *before* the
  // final verify, so we need to add one to get the actual final verify instruction
  const finalExecutedVerifyIp = finalExecutedNonCleanupStep.ip + 1;
  return finalExecutedVerifyIp;
};

// After debugging, we want to verify the full transaction to ensure it is valid (this catches any errors that are not
// necessarily script errors)
const verifyFullTransaction = (
  vm: VM,
  transaction: TransactionBch,
  sourceOutputs: LibauthOutput[],
  getErrorBitauthUri: () => string,
): void => {
  const verificationResult = vm.verify({ sourceOutputs, transaction });

  if (typeof verificationResult === 'string') {
    throw new FailedTransactionError(verificationResult, getErrorBitauthUri());
  }
};

const isSignatureCheckWithoutVerify = (instruction: AuthenticationInstruction): boolean => {
  return [Op.OP_CHECKSIG, Op.OP_CHECKMULTISIG, Op.OP_CHECKDATASIG].includes(instruction.opcode);
};

// Budgets that are counted per operation, so they can run out on the instruction a require statement ends in
const RESOURCE_LIMIT_ERRORS: string[] = [
  AuthenticationErrorBch2025Additions.excessiveOperationCost,
  AuthenticationErrorBch2025Additions.excessiveHashing,
  AuthenticationErrorCommon.exceededMaximumSignatureCheckCount,
  AuthenticationErrorCommon.exceededMaximumOperationCount,
];

const isResourceLimitError = (error: string): boolean => RESOURCE_LIMIT_ERRORS.some((limit) => error.includes(limit));
