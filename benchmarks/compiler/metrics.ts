import { asmToBytecode, asmToScript, bytecodeToScript, countOpcodes, Op, type Script } from '@cashscript/utils';
import type { ContractMetrics } from './types.js';

const STACK_MANAGEMENT_OPS = new Set([
  Op.OP_PICK,
  Op.OP_ROLL,
  Op.OP_DUP,
  Op.OP_2DUP,
  Op.OP_3DUP,
  Op.OP_OVER,
  Op.OP_2OVER,
  Op.OP_SWAP,
  Op.OP_2SWAP,
  Op.OP_ROT,
  Op.OP_2ROT,
  Op.OP_NIP,
  Op.OP_TUCK,
  Op.OP_DROP,
  Op.OP_2DROP,
  Op.OP_DEPTH,
  Op.OP_IFDUP,
  Op.OP_TOALTSTACK,
  Op.OP_FROMALTSTACK,
]);

const INTROSPECTION_OPS = new Set([
  Op.OP_INPUTINDEX,
  Op.OP_ACTIVEBYTECODE,
  Op.OP_TXVERSION,
  Op.OP_TXINPUTCOUNT,
  Op.OP_TXOUTPUTCOUNT,
  Op.OP_TXLOCKTIME,
  Op.OP_UTXOVALUE,
  Op.OP_UTXOBYTECODE,
  Op.OP_OUTPOINTTXHASH,
  Op.OP_OUTPOINTINDEX,
  Op.OP_INPUTBYTECODE,
  Op.OP_INPUTSEQUENCENUMBER,
  Op.OP_OUTPUTVALUE,
  Op.OP_OUTPUTBYTECODE,
  Op.OP_UTXOTOKENCATEGORY,
  Op.OP_UTXOTOKENCOMMITMENT,
  Op.OP_UTXOTOKENAMOUNT,
  Op.OP_OUTPUTTOKENCATEGORY,
  Op.OP_OUTPUTTOKENCOMMITMENT,
  Op.OP_OUTPUTTOKENAMOUNT,
]);

export type BytecodeMetrics = Pick<ContractMetrics, 'bytes' | 'opcount' | 'stackOps' | 'introspectionOps'>;

export function countBytecodeMetrics(bytecodeAsm: string): BytecodeMetrics {
  const scripts = withFunctionBodies(asmToScript(bytecodeAsm));
  const opcodes = scripts.flat().filter((item) => typeof item === 'number');

  return {
    bytes: asmToBytecode(bytecodeAsm).length,
    // Excludes data and OP_0..OP_16 pushes, like `cashc --opcount`
    opcount: scripts.reduce((total, script) => total + countOpcodes(script), 0),
    stackOps: opcodes.filter((opcode) => STACK_MANAGEMENT_OPS.has(opcode)).length,
    introspectionOps: opcodes.filter((opcode) => INTROSPECTION_OPS.has(opcode)).length,
  };
}

// The body of a function is a data push (`<body> <id> OP_DEFINE`), so its opcodes have to be decoded separately
function withFunctionBodies(script: Script): Script[] {
  const functionBodies = script.flatMap((item, i) => {
    const body = script[i - 2];
    return item === Op.OP_DEFINE && body instanceof Uint8Array ? [bytecodeToScript(body)] : [];
  });

  return [script, ...functionBodies.flatMap(withFunctionBodies)];
}
