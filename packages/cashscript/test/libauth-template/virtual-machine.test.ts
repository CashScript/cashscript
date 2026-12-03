import {
  AuthenticationProgramCommon,
  AuthenticationProgramStateBch2026,
  createInstructionSetBch2026,
  createVirtualMachine as createLibauthVirtualMachine,
  createVirtualMachineBch2026,
  createVirtualMachineBchSpec,
  encodeDataPush,
  flattenBinArray,
  OpcodesBch,
} from '@bitauth/libauth';
import { VmTarget } from '../../src/index.js';
import { createVirtualMachine, VM } from '../../src/libauth-template/utils.js';
import { chargeFunctionBodyOnDefine } from '../../src/libauth-template/virtual-machine.js';

const BASE_INSTRUCTION_COST = 100;
const FUNCTION_BODY = new Uint8Array(1000).fill(OpcodesBch.OP_NOP);

// <function body> <0> OP_DEFINE <1>
const DEFINE_SCRIPT = flattenBinArray([
  encodeDataPush(FUNCTION_BODY),
  Uint8Array.of(OpcodesBch.OP_0, OpcodesBch.OP_DEFINE, OpcodesBch.OP_1),
]);

// 4 instructions, and pushed bytes for the function body push, its definition and the final <1>
const DEFINE_SCRIPT_OPERATION_COST = 4 * BASE_INSTRUCTION_COST + FUNCTION_BODY.length + FUNCTION_BODY.length + 1;

// <function body> <0> <0> OP_IF OP_DEFINE OP_ENDIF OP_2DROP <1>
// The skipped OP_DEFINE has a function body and identifier on the stack, like one that is executed
const SKIPPED_DEFINE_SCRIPT = flattenBinArray([
  encodeDataPush(FUNCTION_BODY),
  Uint8Array.of(OpcodesBch.OP_0, OpcodesBch.OP_0, OpcodesBch.OP_IF, OpcodesBch.OP_DEFINE, OpcodesBch.OP_ENDIF),
  Uint8Array.of(OpcodesBch.OP_2DROP, OpcodesBch.OP_1),
]);

const createProgram = (lockingBytecode: Uint8Array): AuthenticationProgramCommon => ({
  inputIndex: 0,
  sourceOutputs: [{ lockingBytecode, valueSatoshis: 1000n }],
  transaction: {
    version: 2,
    locktime: 0,
    inputs: [{
      outpointIndex: 0,
      outpointTransactionHash: new Uint8Array(32),
      sequenceNumber: 0,
      unlockingBytecode: new Uint8Array(),
    }],
    outputs: [{ lockingBytecode: Uint8Array.of(OpcodesBch.OP_RETURN), valueSatoshis: 0n }],
  },
});

const measureOperationCost = (vm: VM, lockingBytecode: Uint8Array): number => {
  const state = vm.evaluate(createProgram(lockingBytecode));
  expect(state.error).toBeUndefined();
  return state.metrics.operationCost;
};

const STOCK_VIRTUAL_MACHINES: Array<[VmTarget, VM]> = [
  [VmTarget.BCH_2026_05, createVirtualMachineBch2026()],
  [VmTarget.BCH_SPEC, createVirtualMachineBchSpec() as unknown as VM],
];

// Workaround for https://github.com/bitauth/libauth/issues/166
describe('createVirtualMachine', () => {
  describe.each(STOCK_VIRTUAL_MACHINES)('OP_DEFINE operation cost (%s)', (vmTarget, stockVm) => {
    it('should charge the function body length when a function is defined', () => {
      expect(measureOperationCost(createVirtualMachine(vmTarget), DEFINE_SCRIPT)).toEqual(DEFINE_SCRIPT_OPERATION_COST);
    });

    it('should not charge the function body length for an OP_DEFINE in a branch that is not executed', () => {
      const operationCost = measureOperationCost(createVirtualMachine(vmTarget), SKIPPED_DEFINE_SCRIPT);

      expect(operationCost).toEqual(measureOperationCost(stockVm, SKIPPED_DEFINE_SCRIPT));
    });
  });

  it('should not charge the function body length twice when libauth already charges it', () => {
    // Stands in for a libauth version that includes the fix
    const instructionSet = createInstructionSetBch2026<AuthenticationProgramStateBch2026>();
    const define = instructionSet.operations[OpcodesBch.OP_DEFINE]!;
    const fixedInstructionSet = {
      ...instructionSet,
      operations: {
        ...instructionSet.operations,
        [OpcodesBch.OP_DEFINE]: (state: AuthenticationProgramStateBch2026): AuthenticationProgramStateBch2026 => {
          const functionBody = state.stack.at(-2)!;
          const nextState = define(state);
          nextState.metrics.stackPushedBytes += functionBody.length;
          return nextState;
        },
      },
    };
    const wrappedFixedVm = createLibauthVirtualMachine(chargeFunctionBodyOnDefine(fixedInstructionSet));

    expect(measureOperationCost(wrappedFixedVm, DEFINE_SCRIPT)).toEqual(DEFINE_SCRIPT_OPERATION_COST);
  });

  // Not a requirement of the SDK: this fails once libauth charges the function body itself. The workaround stays
  // correct when that happens, but it can then be removed together with this test.
  it('is still needed, because stock libauth does not charge the function body length', () => {
    const stockOperationCost = measureOperationCost(createVirtualMachineBch2026(), DEFINE_SCRIPT);

    expect(stockOperationCost).toEqual(DEFINE_SCRIPT_OPERATION_COST - FUNCTION_BODY.length);
  });
});
