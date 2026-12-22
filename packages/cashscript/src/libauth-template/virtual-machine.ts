import {
  AuthenticationProgramBch,
  AuthenticationProgramCommon,
  AuthenticationProgramStateBch,
  AuthenticationProgramStateBch2025,
  AuthenticationProgramStateBch2026,
  AuthenticationProgramStateBchSpec,
  AuthenticationProgramStateCommon,
  AuthenticationVirtualMachine,
  ConsensusBch2025,
  InstructionSet,
  OpcodesBch,
  Operation,
  ResolvedTransactionBch,
  ResolvedTransactionCommon,
  createInstructionSetBch2023,
  createInstructionSetBch2025,
  createInstructionSetBch2026,
  createInstructionSetBchSpec,
  createVirtualMachine as createLibauthVirtualMachine,
  maximumSignatureCheckCount,
} from '@bitauth/libauth';
import { VmTarget } from '../interfaces.js';

export const DEFAULT_VM_TARGET = VmTarget.BCH_2026_05;

export type VM = AuthenticationVirtualMachine<
  ResolvedTransactionCommon,
  AuthenticationProgramCommon,
  AuthenticationProgramStateCommon
>;

// Ceiling for measuring over-budget inputs: max unlocking bytecode length (10,000 bytes on BCH 2026)
const MAX_UNLOCKING_BYTECODE_LENGTH = 10_000;
const MAX_DENSITY_CONTROL_LENGTH = ConsensusBch2025.densityControlBaseLength + MAX_UNLOCKING_BYTECODE_LENGTH;
const MEASURING_BUDGET_CEILING = {
  maximumOperationCost: MAX_DENSITY_CONTROL_LENGTH * ConsensusBch2025.operationCostBudgetPerByte,
  maximumHashDigestIterations: Math.floor(MAX_DENSITY_CONTROL_LENGTH * ConsensusBch2025.hashDigestIterationsPerByteStandard),
  maximumSignatureCheckCount: maximumSignatureCheckCount(MAX_UNLOCKING_BYTECODE_LENGTH),
};

export interface VirtualMachineOptions {
  enforceBudgetLimits?: boolean;
}

export const createVirtualMachine = (vmTarget: VmTarget, { enforceBudgetLimits = true }: VirtualMachineOptions = {}): VM => {
  const instructionSet = createInstructionSet(vmTarget);
  return createLibauthVirtualMachine(
    enforceBudgetLimits ? instructionSet : disableBudgetLimits(instructionSet),
  ) as unknown as VM;
};

type InstructionSetBch<State> = InstructionSet<ResolvedTransactionBch, AuthenticationProgramBch, State>;

// Wraps BCH 2026 / SPEC instruction sets as a workaround for https://github.com/bitauth/libauth/issues/166:
// libauth's OP_DEFINE does not add the length of the function body to the operation cost, while BCHN does.
function createInstructionSet(vmTarget: VmTarget): InstructionSetBch<any> {
  switch (vmTarget) {
    case 'BCH_2023_05':
      return createInstructionSetBch2023<AuthenticationProgramStateBch>();
    case 'BCH_2025_05':
      return createInstructionSetBch2025<AuthenticationProgramStateBch2025>();
    case 'BCH_2026_05':
      return chargeFunctionBodyOnDefine(createInstructionSetBch2026<AuthenticationProgramStateBch2026>());
    case 'BCH_SPEC':
      return chargeFunctionBodyOnDefine(createInstructionSetBchSpec<AuthenticationProgramStateBchSpec>());
    default:
      throw new Error(`Evaluation is not supported for the ${vmTarget} virtual machine.`);
  }
}

// Raises the three unlocking-length-dependent budget limits to the ceiling during evaluation,
// then restores the input's real limits on the final state.
function disableBudgetLimits<State extends AuthenticationProgramStateCommon>(
  instructionSet: InstructionSetBch<State>,
): InstructionSetBch<State> {
  const originalInitialize = instructionSet.initialize!;

  return {
    ...instructionSet,
    initialize: (program) => {
      const state = originalInitialize(program);
      const metrics = state.metrics!;
      return {
        ...state,
        metrics: {
          ...metrics,
          maximumOperationCost: Math.max(metrics.maximumOperationCost, MEASURING_BUDGET_CEILING.maximumOperationCost),
          maximumHashDigestIterations: Math.max(
            metrics.maximumHashDigestIterations,
            MEASURING_BUDGET_CEILING.maximumHashDigestIterations,
          ),
          maximumSignatureCheckCount: Math.max(
            metrics.maximumSignatureCheckCount,
            MEASURING_BUDGET_CEILING.maximumSignatureCheckCount,
          ),
        },
      };
    },
    evaluate: (program, options) => {
      const realMetrics = originalInitialize(program).metrics!;
      const finalState = instructionSet.evaluate(program, options);
      return {
        ...finalState,
        metrics: {
          ...finalState.metrics,
          maximumOperationCost: realMetrics.maximumOperationCost,
          maximumHashDigestIterations: realMetrics.maximumHashDigestIterations,
          maximumSignatureCheckCount: realMetrics.maximumSignatureCheckCount,
        },
      };
    },
  };
}

function chargeFunctionBodyOnDefine<State extends AuthenticationProgramStateBch2026>(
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
