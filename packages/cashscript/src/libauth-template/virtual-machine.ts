import {
  AuthenticationProgramBch,
  AuthenticationProgramStateBch2026,
  AuthenticationProgramStateBchSpec,
  AuthenticationVirtualMachineBch2026,
  AuthenticationVirtualMachineBchSpec,
  InstructionSet,
  OpcodesBch,
  Operation,
  ResolvedTransactionBch,
  createInstructionSetBch2026,
  createInstructionSetBchSpec,
  createVirtualMachine,
} from '@bitauth/libauth';

// Drop-in replacements for libauth's createVirtualMachineBch2026 and createVirtualMachineBchSpec, as a workaround for
// https://github.com/bitauth/libauth/issues/166: libauth's OP_DEFINE does not add the length of the function body to the
// operation cost, while BCHN does (as specified by the Functions CHIP). Without this, local evaluation under-reports the
// operation cost of any contract that defines functions, and accepts transactions that the network rejects for exceeding
// the operation cost budget.
export const createVirtualMachineBch2026 = (): AuthenticationVirtualMachineBch2026 => createVirtualMachine(
  chargeFunctionBodyOnDefine(createInstructionSetBch2026<AuthenticationProgramStateBch2026>()),
);

export const createVirtualMachineBchSpec = (): AuthenticationVirtualMachineBchSpec => createVirtualMachine(
  chargeFunctionBodyOnDefine(createInstructionSetBchSpec<AuthenticationProgramStateBchSpec>()),
);

type InstructionSetBch<State> = InstructionSet<ResolvedTransactionBch, AuthenticationProgramBch, State>;

export function chargeFunctionBodyOnDefine<State extends AuthenticationProgramStateBch2026>(
  instructionSet: InstructionSetBch<State>,
): InstructionSetBch<State> {
  return {
    ...instructionSet,
    operations: {
      ...instructionSet.operations,
      [OpcodesBch.OP_DEFINE]: chargeFunctionBody(instructionSet.operations[OpcodesBch.OP_DEFINE]!),
    },
  };
}

// Only the part of the function body that the wrapped OP_DEFINE did not charge itself is added, so the operation cost
// stays correct (instead of being counted twice) when this runs on a libauth version that includes the fix.
function chargeFunctionBody<State extends AuthenticationProgramStateBch2026>(define: Operation<State>): Operation<State> {
  return (state) => {
    // OP_DEFINE pops <function body> <function identifier>, so these have to be read before it runs
    const functionBodyLength = state.stack.at(-2)?.length ?? 0;
    const { functionCount } = state;
    const { stackPushedBytes } = state.metrics;

    const nextState = define(state);

    const isDefined = nextState.functionCount > functionCount;
    const chargedBytes = nextState.metrics.stackPushedBytes - stackPushedBytes;
    if (isDefined) nextState.metrics.stackPushedBytes += Math.max(functionBodyLength - chargedBytes, 0);

    return nextState;
  };
}
