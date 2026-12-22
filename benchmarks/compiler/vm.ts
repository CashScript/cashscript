import {
  decodeAuthenticationInstructions,
  encodeDataPush,
  flattenBinArray,
  sha256,
  type AuthenticationProgramBch,
} from '@bitauth/libauth';
// Not exported by the SDK. It charges OP_DEFINE for the function body like BCHN does, which libauth's own VM does not.
import {
  createVirtualMachine,
  DEFAULT_VM_TARGET,
  type VM,
} from '../../packages/cashscript/src/libauth-template/virtual-machine.js';
import type { VmMetrics } from './types.js';

export type BenchmarkVm = VM;

type ProgramMetrics = Pick<VmMetrics, 'opCost' | 'instructions' | 'peakStackDepth'> & { budget: number };
type ProgramState = Parameters<VM['stateStep']>[0];

export const createBenchmarkVm = (): BenchmarkVm => createVirtualMachine(DEFAULT_VM_TARGET);

export function encodeP2sh32LockingBytecode(redeemScript: Uint8Array): Uint8Array {
  return flattenBinArray([Uint8Array.of(0xaa, 0x20), sha256.hash(sha256.hash(redeemScript)), Uint8Array.of(0x87)]);
}

export function encodeP2shUnlockingBytecode(argumentsInPushOrder: Uint8Array[], redeemScript: Uint8Array): Uint8Array {
  return flattenBinArray([...argumentsInPushOrder, redeemScript].map((item) => encodeDataPush(item)));
}

// Measures a P2SH spend and throws if the contract does not accept it. The op-cost limit is lifted, so contracts that need
// more than the budget of a single input can be measured too.
export function measureProgram(
  vm: BenchmarkVm,
  name: string,
  program: AuthenticationProgramBch,
  redeemScript: Uint8Array,
): ProgramMetrics {
  const initialMetrics = vm.stateInitialize(program).metrics!;
  const metrics = { ...initialMetrics, maximumOperationCost: Number.MAX_SAFE_INTEGER };

  const state = vm.evaluate(program, { stateOverride: { metrics } });
  const result = vm.stateSuccess(state);
  if (result !== true) throw new Error(`${name} failed VM evaluation: ${result}`);

  return {
    opCost: state.metrics.operationCost!,
    budget: initialMetrics.maximumOperationCost!,
    instructions: state.metrics.evaluatedInstructionCount,
    peakStackDepth: measurePeakStackDepth(vm, program, redeemScript),
  };
}

// The highest number of items on the stack and altstack together while the redeem script runs. The steps are followed one
// by one, because the full trace of vm.debug() does not fit in memory for the larger contracts.
function measurePeakStackDepth(vm: BenchmarkVm, program: AuthenticationProgramBch, redeemScript: Uint8Array): number {
  const { unlockingBytecode } = program.transaction.inputs[program.inputIndex];
  const unlockingState = vm.stateEvaluate(createState(vm, program, unlockingBytecode, []));
  const argumentStack = unlockingState.stack.slice(0, -1); // without the redeem script itself

  let state = createState(vm, program, redeemScript, argumentStack);
  let peak = argumentStack.length;
  while (vm.stateContinue(state)) {
    state = vm.stateStepMutate(state);
    peak = Math.max(peak, state.stack.length + state.alternateStack.length);
  }

  return peak;
}

function createState(
  vm: BenchmarkVm,
  program: AuthenticationProgramBch,
  bytecode: Uint8Array,
  stack: Uint8Array[],
): ProgramState {
  const initialState = vm.stateInitialize(program) as ProgramState;
  return {
    ...initialState,
    metrics: { ...initialState.metrics, maximumOperationCost: Number.MAX_SAFE_INTEGER },
    instructions: decodeAuthenticationInstructions(bytecode),
    program,
    stack,
  };
}
