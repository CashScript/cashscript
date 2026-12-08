import { AbiFunction, AbiInput, Artifact, formatBitAuthScript, sha256 } from '@cashscript/utils';
import { LibauthTokenDetails, SighashType, SignatureAlgorithm, TokenDetails, VmTarget } from '../interfaces.js';
import {
  hexToBin,
  binToHex,
  isHex,
  decodeCashAddress,
  Input,
  assertSuccess,
  decodeAuthenticationInstructions,
  AuthenticationInstructionPush,
  AuthenticationProgramCommon,
  AuthenticationProgramStateCommon,
  AuthenticationVirtualMachine,
  ResolvedTransactionCommon,
  createVirtualMachineBch2023,
  createVirtualMachineBch2025,
} from '@bitauth/libauth';
import { EncodedFunctionArgument } from '../Argument.js';
import { zip } from '../utils.js';
import SignatureTemplate from '../SignatureTemplate.js';
import { Contract } from '../Contract.js';
import { createVirtualMachineBch2026, createVirtualMachineBchSpec } from './virtual-machine.js';

export const DEFAULT_VM_TARGET = VmTarget.BCH_2026_05;

/* eslint-disable @typescript-eslint/indent */
export type VM = AuthenticationVirtualMachine<
  ResolvedTransactionCommon,
  AuthenticationProgramCommon,
  AuthenticationProgramStateCommon
>;
/* eslint-enable @typescript-eslint/indent */

export const createVirtualMachine = (vmTarget: VmTarget): VM => {
  switch (vmTarget) {
    case 'BCH_2023_05':
      return createVirtualMachineBch2023();
    case 'BCH_2025_05':
      return createVirtualMachineBch2025();
    case 'BCH_2026_05':
      return createVirtualMachineBch2026();
    case 'BCH_SPEC':
      // TODO: This typecast is shitty, but it's hard to fix
      return createVirtualMachineBchSpec() as unknown as VM;
    default:
      throw new Error(`Evaluation is not supported for the ${vmTarget} virtual machine.`);
  }
};

export const getLockScriptName = (contract: Contract): string => {
  if (contract.contractType === 'p2s') {
    return `${contract.artifact.contractName}_${binToHex(sha256(hexToBin(contract.lockingBytecode)))}_lock`;
  }

  const result = decodeCashAddress(contract.address);
  if (typeof result === 'string') throw new Error(result);

  return `${contract.artifact.contractName}_${binToHex(result.payload)}_lock`;
};

export const getUnlockScriptName = (contract: Contract, abiFunction: AbiFunction, inputIndex: number): string => {
  return `${contract.artifact.contractName}_${abiFunction.name}_input${inputIndex}_unlock`;
};

export const getSignatureAlgorithmName = (signatureAlgorithm: SignatureAlgorithm): string => {
  const signatureAlgorithmNames = {
    [SignatureAlgorithm.SCHNORR]: 'schnorr_signature',
    [SignatureAlgorithm.ECDSA]: 'ecdsa_signature',
  };

  return signatureAlgorithmNames[signatureAlgorithm];
};

export const getSighashTypeName = (sighashType: SighashType): string => {
  const sighashTypeNames = {
    [SighashType.SIGHASH_ALL]: 'all_outputs',
    [SighashType.SIGHASH_ALL | SighashType.SIGHASH_ANYONECANPAY]: 'all_outputs_single_input',
    [SighashType.SIGHASH_ALL | SighashType.SIGHASH_UTXOS]: 'all_outputs_all_utxos',
    [SighashType.SIGHASH_ALL | SighashType.SIGHASH_ANYONECANPAY | SighashType.SIGHASH_UTXOS]: 'all_outputs_single_input_INVALID_all_utxos',
    [SighashType.SIGHASH_SINGLE]: 'corresponding_output',
    [SighashType.SIGHASH_SINGLE | SighashType.SIGHASH_ANYONECANPAY]: 'corresponding_output_single_input',
    [SighashType.SIGHASH_SINGLE | SighashType.SIGHASH_UTXOS]: 'corresponding_output_all_utxos',
    [SighashType.SIGHASH_SINGLE | SighashType.SIGHASH_ANYONECANPAY | SighashType.SIGHASH_UTXOS]: 'corresponding_output_single_input_INVALID_all_utxos',
    [SighashType.SIGHASH_NONE]: 'no_outputs',
    [SighashType.SIGHASH_NONE | SighashType.SIGHASH_ANYONECANPAY]: 'no_outputs_single_input',
    [SighashType.SIGHASH_NONE | SighashType.SIGHASH_UTXOS]: 'no_outputs_all_utxos',
    [SighashType.SIGHASH_NONE | SighashType.SIGHASH_ANYONECANPAY | SighashType.SIGHASH_UTXOS]: 'no_outputs_single_input_INVALID_all_utxos',
  };

  return sighashTypeNames[sighashType];
};

export const addHexPrefixExceptEmpty = (value: string): string => {
  return value.length > 0 ? `0x${value}` : '';
};

export const formatParametersForDebugging = (types: readonly AbiInput[], args: EncodedFunctionArgument[]): string => {
  if (types.length === 0) return '// none';

  // We reverse the arguments because the order of the arguments in the bytecode is reversed
  const typesAndArguments = zip(types, args).reverse();

  return typesAndArguments.map(([input, arg]) => {
    if (arg instanceof SignatureTemplate) {
      const signatureAlgorithmName = getSignatureAlgorithmName(arg.signatureAlgorithm);
      const sighashTypeName = getSighashTypeName(arg.sighashType);
      return `<${input.name}.${signatureAlgorithmName}.${sighashTypeName}> // ${input.type}`;
    }

    const typeStr = input.type === 'bytes' ? `bytes${arg.length}` : input.type;

    // we output these values as pushdata, comment will contain the type and the value of the variable
    // e.g. <timeout> // int = <0xa08601>
    return `<${input.name}> // ${typeStr} = <${`0x${binToHex(arg)}`}>`;
  }).join('\n');
};

export const formatBytecodeForDebugging = (artifact: Artifact): string => {
  // Old artifacts carry no debug information, so we render the raw bytecode in execution order
  if (!artifact.debug) {
    return artifact.bytecode
      .split(' ')
      .map((asmElement) => (isHex(asmElement) ? `<0x${asmElement}>` : asmElement))
      .join('\n');
  }

  return formatBitAuthScript(artifact.debug, artifact.source);
};

export const serialiseTokenDetails = (
  token?: TokenDetails | LibauthTokenDetails,
): LibauthTemplateTokenDetails | undefined => {
  if (!token) return undefined;

  return {
    amount: token.amount.toString(),
    category: token.category instanceof Uint8Array ? binToHex(token.category) : token.category,
    nft: token.nft ? {
      capability: token.nft.capability,
      commitment: token.nft.commitment instanceof Uint8Array ? binToHex(token.nft.commitment) : token.nft.commitment,
    } : undefined,
  };
};

interface LibauthTemplateTokenDetails {
  amount: string;
  category: string;
  nft?: {
    capability: 'none' | 'mutable' | 'minting';
    commitment: string;
  };
}

export const getSignatureAndPubkeyFromP2PKHInput = (
  libauthInput: Input,
): { signature: Uint8Array; publicKey: Uint8Array } => {
  const inputData = (assertSuccess(
    decodeAuthenticationInstructions(libauthInput.unlockingBytecode))
  ) as AuthenticationInstructionPush[];
  const signature = inputData[0].data;
  const publicKey = inputData[1].data;

  return { signature, publicKey };
};
