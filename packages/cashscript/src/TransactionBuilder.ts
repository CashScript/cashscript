import { decodeTransactionUnsafe, encodeTransaction, hexToBin, Transaction as LibauthTransaction } from '@bitauth/libauth';
import {
  Unlocker,
  Output,
  UnlockableUtxo,
  SpendableUtxo,
  InputOptions,
  isUnlockableUtxo,
  isPlaceholderUnlocker,
  isContractUnlocker,
  BchChangeOutputOptions,
  TokenChangeOutputOptions,
  LibauthOutput,
} from './interfaces.js';
import { FunctionArgument } from './Argument.js';
import { PLACEHOLDER_P2PKH_UNLOCKING_SIZE } from './constants.js';
import { NetworkProvider } from './network/index.js';
import {
  calculateDust,
  cashScriptOutputToLibauthOutput,
  createOpReturnOutput,
  generateLibauthSourceOutputs,
  validateInput,
  validateOutput,
  validateUnlocker,
} from './utils.js';
import {
  InsufficientFundsError,
  InvalidUnlockingBytecodeError,
  PlaceholderUnlockerError,
  TransactionFeeTooHighError,
  TransactionFeePerByteTooHighError,
  TransactionFeePerByteTooLowError,
  TransactionInputsRequiredError,
  TransactionOutputsRequiredError,
  UnlockingBytecodeTooLargeError,
  TransactionTooLargeError,
} from './Errors.js';
import { BuiltTransaction } from './BuiltTransaction.js';
import { getWcContractInfo, WcSourceOutput, WcTransactionObject, WcTransactionOptions } from './walletconnect-utils.js';

/**
 * Options accepted by the `TransactionBuilder` constructor.
 */
export interface TransactionBuilderOptions {
  /** Network provider used to validate addresses, debug, and broadcast the built transaction. */
  provider: NetworkProvider;
  /** Optional absolute cap on the transaction fee. Building throws if the fee exceeds this value. */
  maximumFeeSatoshis?: bigint;
  /** Optional cap on the transaction fee rate in sats/byte. Building throws if exceeded. */
  maximumFeeSatsPerByte?: number;
  /** Allow fungible token inputs to exceed token outputs (implicit burn). Defaults to `false`. */
  allowImplicitFungibleTokenBurn?: boolean;
}

const DEFAULT_SEQUENCE = 0xfffffffe;

/**
 * Mutable fluent builder for assembling and estimating CashScript transactions.
 *
 * Inputs are added via `addInput` / `addInputs` with an `Unlocker` produced by a `Contract` or
 * `SignatureTemplate`, and outputs are added via `addOutput` / `addOutputs`. Call `build()` to
 * validate, sign once, and produce an immutable `BuiltTransaction` for inspection, debugging, or
 * broadcasting — or call `generateWcTransactionObject()` to export an unsigned WalletConnect
 * draft.
 */
export class TransactionBuilder {
  public provider: NetworkProvider;
  public inputs: UnlockableUtxo[] = [];
  public outputs: Output[] = [];

  public locktime: number = 0;
  public options: TransactionBuilderOptions;

  private changeLocks: Record<string, boolean> = {};

  /**
   * Create a new TransactionBuilder.
   *
   * @param options - Builder options, including the network provider and optional fee/burn limits.
   */
  constructor(options: TransactionBuilderOptions) {
    this.provider = options.provider;
    this.options = {
      allowImplicitFungibleTokenBurn: options.allowImplicitFungibleTokenBurn ?? false,
      ...options,
    };
  }

  /**
   * Add a single UTXO as an input to the transaction.
   *
   * @param utxo - The UTXO to spend.
   * @param unlocker - The unlocker to generate the unlocking bytecode for this input. Typically
   *   obtained from `contract.unlock.<functionName>(...args)` or `signatureTemplate.unlockP2PKH()`.
   * @param options - Optional per-input options such as a custom sequence number.
   * @returns This builder for chaining.
   * @throws If the UTXO is invalid.
   */
  addInput(utxo: SpendableUtxo, unlocker: Unlocker, options?: InputOptions): this {
    return this.addInputs([utxo], unlocker, options);
  }

  /**
   * Add multiple UTXOs to the transaction that all share the same unlocker.
   *
   * @param utxos - The UTXOs to spend.
   * @param unlocker - The shared unlocker used to unlock all provided UTXOs.
   * @param options - Optional per-input options applied to every added input.
   * @returns This builder for chaining.
   * @throws If any UTXO is invalid.
   */
  addInputs(utxos: SpendableUtxo[], unlocker: Unlocker, options?: InputOptions): this;

  /**
   * Add multiple UTXOs that each carry their own unlocker.
   *
   * @param utxos - UTXOs that have already been paired with their individual unlockers.
   * @returns This builder for chaining.
   * @throws If any UTXO is missing its unlocker.
   */
  addInputs(utxos: UnlockableUtxo[]): this;

  addInputs(utxos: SpendableUtxo[] | UnlockableUtxo[], unlocker?: Unlocker, options?: InputOptions): this {
    utxos.forEach((utxo) => validateInput(utxo, this.changeLocks));
    if (
      (!unlocker && utxos.some((utxo) => !isUnlockableUtxo(utxo))) ||
      (unlocker && utxos.some((utxo) => isUnlockableUtxo(utxo)))
    ) {
      throw new Error(
        'Either all UTXOs must have an individual unlocker specified, or no UTXOs must have an individual unlocker specified and a shared unlocker must be provided',
      );
    }

    utxos.forEach((utxo, i) =>
      validateUnlocker(utxo, unlocker ?? (utxo as UnlockableUtxo).unlocker, this.inputs.length + i, this.provider.network),
    );

    if (!unlocker) {
      this.inputs = this.inputs.concat(utxos as UnlockableUtxo[]);
      return this;
    }

    this.inputs = this.inputs.concat(utxos.map((utxo) => ({ ...utxo, unlocker, options })));
    return this;
  }

  /**
   * Add a single output to the transaction.
   *
   * @param output - The output to add. Its address, amount and optional token are validated
   *   against the provider's network.
   * @returns This builder for chaining.
   * @throws If the output is invalid.
   */
  addOutput(output: Output): this {
    return this.addOutputs([output]);
  }

  /**
   * Add multiple outputs to the transaction.
   *
   * @param outputs - The outputs to add. Each output is validated against the provider's network.
   * @returns This builder for chaining.
   * @throws If any output is invalid.
   */
  addOutputs(outputs: Output[]): this {
    outputs.forEach((output) => validateOutput(output, this.provider.network, this.changeLocks));
    this.outputs = this.outputs.concat(outputs);
    return this;
  }

  // TODO: allow uint8array for chunks
  /**
   * Append an `OP_RETURN` output containing the provided data chunks. Hex strings prefixed with
   * `0x` are decoded as bytes; other strings are encoded as UTF-8.
   *
   * @param chunks - The data chunks to include after the `OP_RETURN` opcode.
   * @returns This builder for chaining.
   * @throws If a `0x`-prefixed chunk is not a valid hex string.
   */
  addOpReturnOutput(chunks: string[]): this {
    this.addOutput(createOpReturnOutput(chunks));
    return this;
  }

  /**
   * Add a BCH change output for the remaining value after fees, if it exceeds the dust limit. The
   * fee is computed from the transaction size at the configured fee rate; dust-sized change is
   * simply absorbed into the fee.
   *
   * Should be called *after* all explicit inputs and outputs are added.
   *
   * @param changeOutputOptions - The destination address and the fee rate (in sats/byte) to use.
   * @returns This builder for chaining.
   * @throws If the available surplus is insufficient to cover the fee for the configured rate or
   * if a BCH change output was already added.
   */
  addBchChangeOutputIfNeeded(changeOutputOptions: BchChangeOutputOptions): this {
    const totalBchInputAmount = this.inputs.reduce((total, input) => total + input.satoshis, 0n);
    const totalBchOutputAmount = this.outputs.reduce((total, output) => total + output.amount, 0n);

    const tentativeSurplus = totalBchInputAmount - totalBchOutputAmount;

    const { transaction: maxSizeTransaction } = this.buildLibauthTransaction({
      skipChecks: true,
      usePlaceholderSignatures: true,
    });
    const tentativeTransactionSize = BigInt(this.getEncodedTransactionSize(maxSizeTransaction));
    const tentativeFee = BigInt(Math.ceil(changeOutputOptions.feeRate * Number(tentativeTransactionSize)));
    const tentativeChangeAmount = tentativeSurplus - tentativeFee;

    if (tentativeChangeAmount < 0n) {
      throw new InsufficientFundsError(
        totalBchOutputAmount + tentativeFee,
        totalBchInputAmount,
        undefined,
        `Transaction does not have enough funds to cover the transaction fee rate of ${changeOutputOptions.feeRate} even without adding a change output. Current surplus: ${tentativeSurplus}, current fee: ${tentativeFee}, current change amount: ${tentativeChangeAmount}`,
      );
    }

    const tentativeChangeOutput = cashScriptOutputToLibauthOutput({
      to: changeOutputOptions.to,
      amount: tentativeSurplus,
    });
    const transactionSize = BigInt(
      this.getEncodedTransactionSize({
        ...maxSizeTransaction,
        outputs: [...maxSizeTransaction.outputs, tentativeChangeOutput],
      }),
    );
    const calculatedFee = BigInt(Math.ceil(changeOutputOptions.feeRate * Number(transactionSize)));

    const changeAmount = tentativeSurplus - calculatedFee;
    const changeOutput = { to: changeOutputOptions.to, amount: changeAmount };

    const changeOutputDust = calculateDust(changeOutput);
    if (changeAmount < changeOutputDust) {
      this.changeLocks.BCH = true;
      return this;
    }

    this.addOutput(changeOutput);
    this.changeLocks.BCH = true;
    return this;
  }

  /**
   * Add a fungible token change output for the configured category if the transaction's inputs
   * contain more tokens of that category than its outputs. The change output is sent to the
   * provided token address and carries the dust-minimum BCH amount.
   *
   * Should be called *after* all explicit token outputs for the category are added and *before*
   * `addBchChangeOutputIfNeeded`.
   *
   * @param changeOutputOptions - The token category to handle and the destination token address.
   * @returns This builder for chaining.
   * @throws If the destination is not a token-supporting address, or if a corresponding change output
   * or BCH change output was already added.
   */
  addTokenChangeOutputIfNeeded(changeOutputOptions: TokenChangeOutputOptions): this {
    const category = changeOutputOptions.category.toLowerCase();
    const { to } = changeOutputOptions;

    const inputAmount = this.inputs
      .filter((input) => input.token?.category.toLowerCase() === category)
      .reduce((total, input) => total + input.token!.amount, 0n);

    const outputAmount = this.outputs
      .filter((output) => output.token?.category.toLowerCase() === category)
      .reduce((total, output) => total + output.token!.amount, 0n);

    const changeAmount = inputAmount - outputAmount;
    if (changeAmount <= 0n) {
      this.changeLocks[category] = true;
      return this;
    }

    const changeOutput: Output = {
      to,
      amount: 0n,
      token: { amount: changeAmount, category },
    };
    changeOutput.amount = calculateDust(changeOutput);

    this.addOutput(changeOutput);
    this.changeLocks[category] = true;
    return this;
  }

  /**
   * Build the draft transaction (skipping fee and burn checks) and return its encoded byte length.
   * Inputs with a placeholder unlocker are counted at the size they take up once the wallet signs them.
   *
   * @returns The estimated size of the transaction in bytes.
   */
  getTransactionSize(): bigint {
    const { transaction } = this.buildLibauthTransaction({ skipChecks: true });
    return BigInt(this.getEncodedTransactionSize(transaction));
  }

  /**
   * Calculate the draft transaction fee in satoshis and the fee per byte.
   *
   * @returns The transaction fee in satoshis and the fee per byte.
   */
  calculateTransactionFee(): { feeSats: bigint; feeSatsPerByte: number } {
    const transactionSize = this.getTransactionSize();
    const totalInputAmount = this.inputs.reduce((total, input) => total + input.satoshis, 0n);
    const totalOutputAmount = this.outputs.reduce((total, output) => total + output.amount, 0n);
    const feeSats = totalInputAmount - totalOutputAmount;
    const feeSatsPerByte = Number((Number(feeSats) / Number(transactionSize)).toFixed(2));
    return { feeSats, feeSatsPerByte };
  }

  /**
   * Set the `nLockTime` of the transaction.
   *
   * @param locktime - The absolute locktime to use (block height or UNIX timestamp).
   * @returns This builder for chaining.
   * @throws If the locktime is not an unsigned 32-bit integer.
   */
  setLocktime(locktime: number): this {
    if (!Number.isInteger(locktime) || locktime < 0 || locktime > 0xffffffff) {
      throw new Error(`Locktime ${locktime} should be an integer between 0 and 4294967295`);
    }

    this.locktime = locktime;
    return this;
  }

  /**
   * Validate, sign once, and snapshot the draft into an immutable `BuiltTransaction`.
   *
   * Rejects transactions containing placeholder unlockers or signatures (use `generateWcTransactionObject()` for
   * unsigned WalletConnect drafts instead). Further mutations on this builder do not affect
   * previously built `BuiltTransaction` instances.
   *
   * @returns An immutable `BuiltTransaction` ready to inspect, debug, or broadcast.
   * @throws If the transaction contains placeholder unlockers or signatures, fails fee/size/input/output checks,
   *   or implicitly burns fungible tokens without `allowImplicitFungibleTokenBurn` enabled.
   */
  build(): BuiltTransaction {
    const placeholderInputIndex = this.inputs.findIndex(
      ({ unlocker }) => isPlaceholderUnlocker(unlocker) || hasPlaceholderSignature(unlocker),
    );
    if (placeholderInputIndex !== -1) {
      throw new PlaceholderUnlockerError(placeholderInputIndex);
    }

    const { transaction } = this.buildLibauthTransaction();
    const encodedBytes = encodeTransaction(transaction);

    return new BuiltTransaction({
      provider: this.provider,
      inputs: this.inputs,
      outputs: this.outputs,
      locktime: this.locktime,
      encodedBytes,
    });
  }

  /**
   * Build the transaction and format it as a BCH WalletConnect transaction object suitable for
   * signing and broadcasting via a BCH WalletConnect-compatible Bitcoin Cash wallet. Supports
   * placeholder unlockers for inputs that the connected wallet will sign.
   *
   * See the [BCH WalletConnect spec](https://github.com/mainnet-pat/wc2-bch-bcr) for the object format.
   *
   * @param options - Optional WalletConnect options such as `broadcast` and `userPrompt`.
   * @returns A WalletConnect transaction object ready to be sent to a WalletConnect wallet.
   * @throws If the transaction cannot be built (fee exceeds limit or fungible tokens burned).
   */
  generateWcTransactionObject(options?: WcTransactionOptions): WcTransactionObject {
    const { transaction: builtTransaction, sourceOutputs: libauthSourceOutputs } = this.buildLibauthTransaction();
    const transaction = decodeTransactionUnsafe(encodeTransaction(builtTransaction));

    const sourceOutputs: WcSourceOutput[] = libauthSourceOutputs.map((sourceOutput, index) => {
      return {
        ...sourceOutput,
        ...transaction.inputs[index],
        ...getWcContractInfo(this.inputs[index]),
      };
    });
    return { ...options, transaction, sourceOutputs };
  }

  private buildLibauthTransaction(options: { skipChecks?: boolean; usePlaceholderSignatures?: boolean } = {}): {
    transaction: LibauthTransaction;
    sourceOutputs: LibauthOutput[];
  } {
    const { skipChecks = false, usePlaceholderSignatures = false } = options;

    if (!skipChecks) {
      this.checkFungibleTokenBurn();
      this.checkInputsAndOutputs();
    }

    const inputs: LibauthTransaction['inputs'] = this.inputs.map((utxo) => ({
      outpointIndex: utxo.vout,
      outpointTransactionHash: hexToBin(utxo.txid),
      sequenceNumber: utxo.options?.sequence ?? DEFAULT_SEQUENCE,
      unlockingBytecode: new Uint8Array(),
    }));

    const outputs = this.outputs.map(cashScriptOutputToLibauthOutput);

    const transaction: LibauthTransaction = {
      inputs,
      locktime: this.locktime,
      outputs,
      version: 2,
    };

    // Generate source outputs from inputs (for signing with SIGHASH_UTXOS)
    const sourceOutputs = generateLibauthSourceOutputs(this.inputs);

    const inputScripts = this.inputs.map((input, inputIndex) =>
      input.unlocker.generateUnlockingBytecode({ transaction, sourceOutputs, inputIndex, usePlaceholderSignatures }),
    );

    inputScripts.forEach((script, i) => {
      if (!(script instanceof Uint8Array)) throw new InvalidUnlockingBytecodeError(i);
      if (!skipChecks) this.checkUnlockingBytecodeSize(script);
      transaction.inputs[i].unlockingBytecode = script;
    });

    if (!skipChecks) {
      const transactionSize = this.getEncodedTransactionSize(transaction);
      this.checkFee(transactionSize);
      this.checkTransactionSize(transactionSize);
    }

    return { transaction, sourceOutputs };
  }

  // Placeholder unlockers serialise as an empty unlocking script, so their eventual signed size is added here
  private getEncodedTransactionSize(transaction: LibauthTransaction): number {
    const placeholderInputCount = this.inputs.filter((input) => isPlaceholderUnlocker(input.unlocker)).length;
    return encodeTransaction(transaction).byteLength + placeholderInputCount * PLACEHOLDER_P2PKH_UNLOCKING_SIZE;
  }

  private checkFee(transactionSize: number): void {
    const totalInputAmount = this.inputs.reduce((total, input) => total + input.satoshis, 0n);
    const totalOutputAmount = this.outputs.reduce((total, output) => total + output.amount, 0n);

    const fee = totalInputAmount - totalOutputAmount;
    const feePerByte = Number(fee) / transactionSize;

    if (this.options.maximumFeeSatoshis && fee > this.options.maximumFeeSatoshis) {
      throw new TransactionFeeTooHighError(fee, this.options.maximumFeeSatoshis);
    }

    // The limits are checked against the exact fee per byte, which is only rounded (away from the limit) for display
    if (this.options.maximumFeeSatsPerByte && feePerByte > this.options.maximumFeeSatsPerByte) {
      throw new TransactionFeePerByteTooHighError(Math.ceil(feePerByte * 100) / 100, this.options.maximumFeeSatsPerByte);
    }

    const STANDARD_MIN_FEE_PER_BYTE = 1.0;
    if (feePerByte < STANDARD_MIN_FEE_PER_BYTE) {
      throw new TransactionFeePerByteTooLowError(Math.floor(feePerByte * 100) / 100, STANDARD_MIN_FEE_PER_BYTE);
    }
  }

  private checkFungibleTokenBurn(): void {
    if (this.options.allowImplicitFungibleTokenBurn) return;

    const tokenInputAmounts: Record<string, bigint> = {};
    const tokenOutputAmounts: Record<string, bigint> = {};

    for (const input of this.inputs) {
      if (input.token?.amount) {
        const category = input.token.category.toLowerCase();
        tokenInputAmounts[category] = (tokenInputAmounts[category] || 0n) + input.token.amount;
      }
    }
    for (const output of this.outputs) {
      if (output.token?.amount) {
        const category = output.token.category.toLowerCase();
        tokenOutputAmounts[category] = (tokenOutputAmounts[category] || 0n) + output.token.amount;
      }
    }

    for (const [category, inputAmount] of Object.entries(tokenInputAmounts)) {
      const outputAmount = tokenOutputAmounts[category] || 0n;
      if (outputAmount < inputAmount) {
        throw new Error(
          `Implicit burning of fungible tokens for category ${category} is not allowed (input amount: ${inputAmount}, output amount: ${outputAmount}). If this is intended, set allowImplicitFungibleTokenBurn to true.`,
        );
      }
    }
  }

  private checkInputsAndOutputs(): void {
    if (this.inputs.length === 0) {
      throw new TransactionInputsRequiredError();
    }

    if (this.outputs.length === 0) {
      throw new TransactionOutputsRequiredError();
    }
  }

  private checkUnlockingBytecodeSize(script: Uint8Array): void {
    const MAX_UNLOCKING_BYTECODE_SIZE = 10_000;
    if (script.byteLength > MAX_UNLOCKING_BYTECODE_SIZE) {
      throw new UnlockingBytecodeTooLargeError(script.byteLength, MAX_UNLOCKING_BYTECODE_SIZE);
    }
  }

  private checkTransactionSize(transactionSize: number): void {
    const TX_MAX_STANDARD_SIZE = 100_000;
    if (transactionSize > TX_MAX_STANDARD_SIZE) {
      throw new TransactionTooLargeError(transactionSize, TX_MAX_STANDARD_SIZE);
    }
  }
}

// Schnorr and ECDSA, see placeholderSignature() and SignatureTemplate.generatePlaceholderSignature()
const PLACEHOLDER_SIGNATURE_SIZES = [65, 72];

// Only `sig` parameters are checked, because an all-zero value can be valid data for other types
const hasPlaceholderSignature = (unlocker: Unlocker): boolean =>
  isContractUnlocker(unlocker) &&
  unlocker.abiFunction.inputs.some(({ type }, i) => type === 'sig' && isPlaceholderSignature(unlocker.params[i]));

const isPlaceholderSignature = (argument: FunctionArgument): boolean => {
  const signature = typeof argument === 'string' ? hexToBin(argument.replace(/^0x/, '')) : argument;
  return (
    signature instanceof Uint8Array &&
    PLACEHOLDER_SIGNATURE_SIZES.includes(signature.length) &&
    signature.every((byte) => byte === 0)
  );
};
