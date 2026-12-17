import {
  cashAddressToLockingBytecode,
  decodeCashAddress,
  addressContentsToLockingBytecode,
  lockingBytecodeToCashAddress,
  binToHex,
  Transaction,
  generateSigningSerializationBch,
  utf8ToBin,
  hexToBin,
  LockingBytecodeType,
  encodeTransactionOutput,
  isHex,
  bigIntToCompactUint,
  NonFungibleTokenCapability,
  SigningSerializationFlag,
} from '@bitauth/libauth';
import { encodeInt, hash160, hash256, Op, Script, scriptToBytecode, encodeNullDataScript } from '@cashscript/utils';
import {
  Utxo,
  Output,
  Network,
  LibauthOutput,
  TokenDetails,
  AddressType,
  UnlockableUtxo,
  LibauthTokenDetails,
  ContractType,
  SighashType,
  SpendableUtxo,
  Unlocker,
  isContractUnlocker,
  isP2PKHUnlocker,
  isPlaceholderUnlocker,
} from './interfaces.js';
import { VERSION_SIZE, LOCKTIME_SIZE } from './constants.js';
import {
  OutputSatoshisTooSmallError,
  OutputTokenAmountTooSmallError,
  TokensToNonTokenAddressError,
  InputMissingLockingBytecodeError,
  UndefinedInputError,
  UnlockerLockingBytecodeMismatchError,
  OutputAddressNetworkMismatchError,
  OutputTokenCategoryInvalidError,
  OutputTokenCommitmentInvalidError,
  OutputTokenCommitmentTooLongError,
  OpReturnSizeTooLargeError,
  OutputBchChangeLockedError,
  OutputTokenChangeLockedError,
} from './Errors.js';

// ////////// PARAMETER VALIDATION ////////////////////////////////////////////
export function validateInput(utxo: Utxo, changeLocks: Record<string, boolean>): void {
  if (!utxo) {
    throw new UndefinedInputError();
  }

  if (!utxo.lockingBytecode) {
    throw new InputMissingLockingBytecodeError();
  }

  validateChangeLocks(changeLocks, utxo.token?.category);
}

// A UTXO/unlocker mismatch would be rejected by the network, so we catch it locally with a descriptive error
export function validateUnlocker(utxo: SpendableUtxo, unlocker: Unlocker, inputIndex: number, network: Network): void {
  const unlockerLockingBytecode = getUnlockerLockingBytecode(unlocker);
  if (unlockerLockingBytecode === undefined) return;
  if (utxo.lockingBytecode.toLowerCase() === unlockerLockingBytecode.toLowerCase()) return;

  throw new UnlockerLockingBytecodeMismatchError(
    inputIndex,
    formatLockingBytecode(utxo.lockingBytecode, network),
    formatLockingBytecode(unlockerLockingBytecode, network),
    describeUnlocker(unlocker),
  );
}

// The locking bytecode this unlocker is able to unlock
function getUnlockerLockingBytecode(unlocker: Unlocker): string | undefined {
  if (isContractUnlocker(unlocker)) return unlocker.contract.lockingBytecode;
  if (isP2PKHUnlocker(unlocker)) return binToHex(publicKeyToP2PKHLockingBytecode(unlocker.template.publicKey));
  if (isPlaceholderUnlocker(unlocker)) return unlocker.lockingBytecode;
  return undefined;
}

function describeUnlocker(unlocker: Unlocker): string {
  if (isContractUnlocker(unlocker)) {
    return `unlocker for function "${unlocker.abiFunction.name}" of contract "${unlocker.contract.name}"`;
  }

  if (isP2PKHUnlocker(unlocker)) {
    return `P2PKH unlocker for public key ${binToHex(unlocker.template.publicKey)}`;
  }

  if (isPlaceholderUnlocker(unlocker)) {
    return 'placeholder P2PKH unlocker';
  }

  return 'custom unlocker';
}

function formatLockingBytecode(lockingBytecode: string, network: Network): string {
  const prefix = getNetworkPrefix(network);
  const result = lockingBytecodeToCashAddress({ bytecode: hexToBin(lockingBytecode), prefix });
  if (typeof result === 'string') return `locking bytecode ${lockingBytecode}`;
  return `address ${result.address} (locking bytecode ${lockingBytecode})`;
}

export function validateOutput(output: Output, network: Network, changeLocks: Record<string, boolean>): void {
  validateChangeLocks(changeLocks, output.token?.category);

  if (isOpReturnOutput(output)) {
    const OP_RETURN_MAX_SIZE = 223;
    if (output.to.byteLength > OP_RETURN_MAX_SIZE) {
      throw new OpReturnSizeTooLargeError(output.to.byteLength, OP_RETURN_MAX_SIZE);
    }
    return;
  }

  const minimumAmount = calculateDust(output);
  if (output.amount < minimumAmount) {
    throw new OutputSatoshisTooSmallError(output.amount, minimumAmount);
  }

  if (output.token) {
    if (output.token.amount < 0n) {
      throw new OutputTokenAmountTooSmallError(output.token.amount);
    }

    if (typeof output.token.category !== 'string' || !isHex(output.token.category)) {
      throw new OutputTokenCategoryInvalidError(output.token.category);
    }

    if (output.token.nft && (typeof output.token.nft.commitment !== 'string' || !isHex(output.token.nft.commitment))) {
      throw new OutputTokenCommitmentInvalidError(output.token.nft.commitment);
    }

    const NFT_COMMITMENT_MAX_SIZE = 128;
    if (output.token.nft && output.token.nft.commitment.length > NFT_COMMITMENT_MAX_SIZE * 2) {
      throw new OutputTokenCommitmentTooLongError(output.token.nft.commitment, NFT_COMMITMENT_MAX_SIZE);
    }
  }

  // If the output is not an address (so it is P2S), then we don't need to do any address validation
  if (typeof output.to !== 'string') return;

  if (output.token && !isTokenAddress(output.to)) {
    throw new TokensToNonTokenAddressError(output.to);
  }

  const addressPrefix = getNetworkPrefixForAddress(output.to);
  const networkPrefix = getNetworkPrefix(network);
  if (addressPrefix !== networkPrefix) {
    throw new OutputAddressNetworkMismatchError(output.to, networkPrefix);
  }
}

function validateChangeLocks(changeLocks: Record<string, boolean>, category?: string): void {
  if (changeLocks.BCH) {
    throw new OutputBchChangeLockedError();
  }

  if (category && changeLocks[category.toLowerCase()]) {
    throw new OutputTokenChangeLockedError(category);
  }
}

export function isOpReturnOutput(output: Output): output is Output & { to: Uint8Array } {
  return typeof output.to !== 'string' && output.to[0] === Op.OP_RETURN;
}

/**
 * Calculate the minimum standard satoshi amount (dust threshold) required for an output.
 *
 * @param output - The output destination and optional token details (`amount` does not affect dust).
 * @returns The minimum satoshi amount as a `bigint`.
 */
export function calculateDust(output: Omit<Output, 'amount'> & { amount?: bigint }): bigint {
  const outputSize = getOutputSize({ amount: 0n, ...output });
  // Formula used to calculate the minimum allowed output
  return 444n + BigInt(outputSize) * 3n;
}

export function getOutputSize(output: Output): number {
  const encodedOutput = encodeOutput(output);
  return encodedOutput.byteLength;
}

export function encodeOutput(output: Output): Uint8Array {
  return encodeTransactionOutput(cashScriptOutputToLibauthOutput(output));
}

export function cashScriptOutputToLibauthOutput(output: Output): LibauthOutput {
  return {
    lockingBytecode: typeof output.to === 'string' ? addressToLockScript(output.to) : output.to,
    valueSatoshis: output.amount,
    token: output.token && {
      ...output.token,
      category: hexToBin(output.token.category),
      nft: output.token.nft && {
        ...output.token.nft,
        commitment: hexToBin(output.token.nft.commitment),
      },
    },
  };
}

export function libauthOutputToCashScriptOutput(output: LibauthOutput): Output {
  return {
    to: output.lockingBytecode,
    amount: output.valueSatoshis,
    token: output.token && libauthTokenDetailsToCashScriptTokenDetails(output.token),
  };
}

export function libauthOutputToSpendableUtxo(output: LibauthOutput, txid: string, vout: number): SpendableUtxo {
  return {
    txid,
    vout,
    satoshis: output.valueSatoshis,
    lockingBytecode: binToHex(output.lockingBytecode),
    ...(output.token ? { token: libauthTokenDetailsToCashScriptTokenDetails(output.token) } : {}),
  };
}

export function libauthTokenDetailsToCashScriptTokenDetails(token: LibauthTokenDetails): TokenDetails {
  return {
    ...token,
    category: binToHex(token.category),
    nft: token.nft && {
      ...token.nft,
      commitment: binToHex(token.nft.commitment),
    },
  };
}

export function generateLibauthSourceOutputs(inputs: UnlockableUtxo[]): LibauthOutput[] {
  const sourceOutputs = inputs.map((input) => {
    const sourceOutput = {
      amount: input.satoshis,
      to: hexToBin(input.lockingBytecode),
      token: input.token,
    };

    return cashScriptOutputToLibauthOutput(sourceOutput);
  });
  return sourceOutputs;
}

function isTokenAddress(address: string): boolean {
  const result = decodeCashAddress(address);
  if (typeof result === 'string') throw new Error(result);
  const supportsTokens = result.type === 'p2pkhWithTokens' || result.type === 'p2shWithTokens';
  return supportsTokens;
}

function getNetworkPrefixForAddress(address: string): string {
  const result = decodeCashAddress(address);
  if (typeof result === 'string') throw new Error(result);
  return result.prefix;
}

// ////////// SIZE CALCULATIONS ///////////////////////////////////////////////
export function getInputSize(inputScript: Uint8Array): number {
  const scriptSize = inputScript.byteLength;
  const varIntSize = scriptSize > 252 ? 3 : 1;
  return 32 + 4 + varIntSize + scriptSize + 4;
}

export function getTxSizeWithoutInputs(outputs: Output[]): number {
  // Transaction format:
  // Version (4 Bytes)
  // TxIn Count (1 ~ 9B)
  // For each TxIn:
  //   Outpoint (36B)
  //   Script Length (1 ~ 9B)
  //   ScriptSig(?)
  //   Sequence (4B)
  // TxOut Count (1 ~ 9B)
  // For each TxOut:
  //   Value (8B)
  //   Script Length(1 ~ 9B)*
  //   Script (?)*
  // LockTime (4B)

  let size = VERSION_SIZE + LOCKTIME_SIZE;
  size += outputs.reduce((acc, output) => acc + getOutputSize(output), 0);
  // Add tx-out count (accounting for a potential change output)
  size += bigIntToCompactUint(BigInt(outputs.length + 1)).byteLength;

  return size;
}

// ////////// BUILD OBJECTS ///////////////////////////////////////////////////
export function createUnlockingBytecode(
  contractType: ContractType,
  contractBytecode: Uint8Array,
  encodedArgs: Uint8Array[],
  selector?: number,
): Uint8Array {
  const unlockScript = [...encodedArgs].reverse();
  if (selector !== undefined) unlockScript.push(encodeInt(BigInt(selector)));

  // P2S inputs do not need to provide the redeem script
  if (contractType === 'p2s') return scriptToBytecode(unlockScript);

  // Create input script and compile it to bytecode
  const inputScript = [...unlockScript, contractBytecode];
  return scriptToBytecode(inputScript);
}

export function createOpReturnOutput(opReturnData: string[]): Output {
  const script = [Op.OP_RETURN, ...opReturnData.map((output: string) => toBin(output))];

  return { to: encodeNullDataScript(script), amount: 0n };
}

function toBin(output: string): Uint8Array {
  if (!output.startsWith('0x')) return utf8ToBin(output);

  const hex = output.slice(2);
  if (!isHex(hex)) {
    throw new Error(`OP_RETURN chunk should be a valid hex string with an even number of digits, found '${output}'`);
  }

  return hexToBin(hex);
}

// BCH consensus requires the fork id flag on every signing serialization
export function toSigningSerializationType(sighashType: SighashType): number {
  return sighashType | SigningSerializationFlag.forkId;
}

export function createSighashPreimage(
  transaction: Transaction,
  sourceOutputs: LibauthOutput[],
  inputIndex: number,
  coveredBytecode: Uint8Array,
  sighashType: SighashType,
): Uint8Array {
  const context = { inputIndex, sourceOutputs, transaction };
  const signingSerializationType = new Uint8Array([toSigningSerializationType(sighashType)]);

  const sighashPreimage = generateSigningSerializationBch(context, { coveredBytecode, signingSerializationType });

  return sighashPreimage;
}

export function toRegExp(reasons: string[]): RegExp {
  return new RegExp(reasons.join('|').replace(/\(/g, '\\(').replace(/\)/g, '\\)'));
}

export function scriptToAddress(script: Script, network: string, addressType: AddressType, tokenSupport: boolean): string {
  const bytecode = scriptToP2SHLockingBytecode(script, addressType);
  const prefix = getNetworkPrefix(network);

  const result = lockingBytecodeToCashAddress({ bytecode, prefix, tokenSupport });
  if (typeof result === 'string') throw new Error(result);

  return result.address;
}

export function scriptToP2SHLockingBytecode(script: Script, addressType: AddressType): Uint8Array {
  const scriptBytecode = scriptToBytecode(script);
  const scriptHash = addressType === 'p2sh20' ? hash160(scriptBytecode) : hash256(scriptBytecode);
  const addressContents = { payload: scriptHash, type: LockingBytecodeType[addressType] };
  const lockingBytecode = addressContentsToLockingBytecode(addressContents);
  return lockingBytecode;
}

export function publicKeyToP2PKHLockingBytecode(publicKey: Uint8Array): Uint8Array {
  const pubkeyHash = hash160(publicKey);
  const addressContents = { payload: pubkeyHash, type: LockingBytecodeType.p2pkh };
  const lockingBytecode = addressContentsToLockingBytecode(addressContents);
  return lockingBytecode;
}

export function utxoComparator(a: Utxo, b: Utxo): number {
  if (a.satoshis > b.satoshis) return 1;
  if (a.satoshis < b.satoshis) return -1;
  return 0;
}

export function utxoTokenComparator(a: Utxo, b: Utxo): number {
  if (!a.token || !b.token) throw new Error('UTXO does not have token data');
  if (!a.token.category !== !b.token.category) throw new Error('UTXO token categories do not match');
  if (a.token.amount > b.token.amount) return 1;
  if (a.token.amount < b.token.amount) return -1;
  return 0;
}

/**
 * Helper function to convert an address to a locking script
 *
 * @param address   Address to convert to locking script
 *
 * @returns a locking script corresponding to the passed address
 */
export function addressToLockScript(address: string): Uint8Array {
  const result = cashAddressToLockingBytecode(address);
  if (typeof result === 'string') throw new Error(result);

  return result.bytecode;
}

export function getNetworkPrefix(network: string): 'bitcoincash' | 'bchtest' | 'bchreg' {
  switch (network) {
    case Network.MAINNET:
      return 'bitcoincash';
    case Network.TESTNET4:
    case Network.TESTNET3:
    case Network.CHIPNET:
    case Network.MOCKNET:
      return 'bchtest';
    case Network.REGTEST:
      return 'bchreg';
    default:
      return 'bitcoincash';
  }
}

const randomInt = (): bigint => BigInt(Math.floor(Math.random() * 10000));

// Transaction ids, token categories and NFT commitments are random bytes, so tests that create many random UTXOs
// or tokens don't end up with colliding outpoints or categories
const randomBytesHex = (length: number): string => binToHex(crypto.getRandomValues(new Uint8Array(length)));

/**
 * Generate a random `Utxo` for use with `MockNetworkProvider.addUtxo` in tests and examples.
 * Fields can be overridden by passing a `defaults` object.
 *
 * @param defaults - Values that override the randomly generated fields.
 * @returns A synthetic UTXO with random `txid`, `vout`, and `satoshis`.
 */
export const randomUtxo = <T extends Partial<Utxo>>(defaults?: T): Utxo & T =>
  ({
    txid: randomBytesHex(32),
    vout: Math.floor(Math.random() * 10),
    satoshis: 100_000n + randomInt(),
    ...defaults,
  }) as Utxo & T;

/**
 * Generate random fungible `TokenDetails` for use in tests and examples. Fields can be overridden
 * by passing a `defaults` object.
 *
 * @param defaults - Values that override the randomly generated fields.
 * @returns Synthetic token details (no NFT commitment) with a random category and amount.
 */
export const randomToken = (defaults?: Partial<TokenDetails>): TokenDetails => ({
  ...{
    category: randomBytesHex(32),
    amount: 100_000n + randomInt(),
  },
  ...defaults,
});

/**
 * Generate random NFT `TokenDetails` (`amount: 0n`, random commitment, `none` capability) for
 * use in tests and examples. Fields can be overridden by passing a `defaults` object.
 *
 * @param defaults - Values that override the randomly generated fields.
 * @returns Synthetic NFT token details.
 */
export const randomNFT = (defaults?: Partial<TokenDetails>): TokenDetails => ({
  ...{
    category: randomBytesHex(32),
    amount: 0n,
    nft: {
      commitment: randomBytesHex(4),
      capability: NonFungibleTokenCapability.none,
    },
  },
  ...defaults,
});

// https://stackoverflow.com/questions/40929260/find-last-index-of-element-inside-array-by-certain-condition
export function findLastIndex<T>(array: Array<T>, predicate: (value: T, index: number, obj: T[]) => boolean): number {
  let l = array.length;
  while (l--) {
    if (predicate(array[l], l, array)) return l;
  }
  return -1;
}

// JSON.stringify version that can serialize otherwise unsupported types (bigint and Uint8Array)
export const extendedStringify = (obj: any, spaces?: number): string =>
  JSON.stringify(
    obj,
    (_, v) => {
      if (typeof v === 'bigint') {
        return `${v.toString()}`;
      }
      if (v instanceof Uint8Array) {
        return `${binToHex(v)}`;
      }
      return v;
    },
    spaces,
  );

export const zip = <T, U>(a: readonly T[], b: readonly U[]): [T, U][] =>
  Array.from(Array(Math.max(b.length, a.length)), (_, i) => [a[i], b[i]]);

export const isFungibleTokenUtxo = (utxo: Utxo): boolean =>
  utxo.token !== undefined && utxo.token.amount > 0n && utxo.token.nft === undefined;

export const isNonTokenUtxo = (utxo: Utxo): boolean => utxo.token === undefined;

export const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// Official SemVer 2.0.0 BNF grammar with optional leading 'v' (matching node-semver strict parsing).
// Linear-time anchored regex (disjoint identifiers, no nested quantifiers); length capped at 256.
const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+(?:[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

// Equivalent to semver.satisfies(version, `>=${minMajor}.${minMinor}.${minPatch}`, { includePrerelease: true })
export const isVersionAtLeast = (version: string, minMajor: number, minMinor: number, minPatch: number): boolean => {
  if (typeof version !== 'string' || version.length > 256) return false;

  const match = SEMVER_RE.exec(version.trim());
  if (!match) return false;

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return false;
  }

  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  if (patch !== minPatch) return patch > minPatch;

  // Equal major.minor.patch: any prerelease tag sorts strictly below the release (SemVer §11.3)
  return match[4] === undefined;
};
