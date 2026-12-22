import {
  binToHex,
  decodeTransactionUnsafe,
  hexToBin,
  Transaction as LibauthTransaction,
  WalletTemplate,
} from '@bitauth/libauth';
import semver from 'semver';
import {
  BitauthTemplateOptions,
  isContractUnlocker,
  isP2PKHUnlocker,
  isStandardUnlockableUtxo,
  LibauthOutput,
  Output,
  SpendableUtxo,
  TokenDetails,
  UnlockableUtxo,
  VmResourceUsage,
} from './interfaces.js';
import { MockNetworkProvider, NetworkProvider } from './network/index.js';
import { FailedTransactionError } from './Errors.js';
import { DebugResults, debugTransaction } from './debugging.js';
import SignatureTemplate from './SignatureTemplate.js';
import { getBitauthUri, getLibauthTemplate } from './libauth-template/LibauthTemplate.js';
import { createVirtualMachine, DEFAULT_VM_TARGET, VirtualMachineOptions } from './libauth-template/virtual-machine.js';
import { computeTxid, extractOutputsAsUtxos } from './transaction-utils.js';
import { generateLibauthSourceOutputs } from './utils.js';

export interface BuiltTransactionData {
  provider: NetworkProvider;
  inputs: UnlockableUtxo[];
  outputs: Output[];
  locktime: number;
  encodedBytes: Uint8Array;
}

/**
 * Immutable snapshot of a finalized, signed CashScript transaction returned by
 * `TransactionBuilder.build()`.
 *
 * Captures the signed transaction bytes together with the SDK metadata (inputs, unlockers,
 * outputs, source outputs, and network provider) so that inspection (`hex`, `txid`, `size`, `fee`,
 * `outputsAsUtxos`), local debugging (`debug`, `getVmResourceUsage`, `getBitauthUri`,
 * `getLibauthTemplate`), and broadcasting (`send`) all operate on the exact same signed bytes
 * without re-signing.
 */
export class BuiltTransaction {
  /** Network provider used to broadcast the transaction and determine the VM target for debugging. */
  public readonly provider: NetworkProvider;
  /** Signed transaction encoded as a lowercase hex string. */
  public readonly hex: string;
  /** Transaction ID (64-character lowercase hex, display byte order). */
  public readonly txid: string;
  /** Encoded transaction size in bytes. */
  public readonly size: number;
  /** Transaction fee in satoshis (total input satoshis minus total output satoshis). */
  public readonly fee: bigint;
  /** Absolute `nLockTime` of the transaction. */
  public readonly locktime: number;
  /** Immutable snapshot of the spent input UTXOs and their unlockers. */
  public readonly inputs: readonly UnlockableUtxo[];
  /** Immutable snapshot of the transaction outputs. */
  public readonly outputs: readonly Output[];

  /** @internal */
  constructor(data: BuiltTransactionData) {
    this.provider = data.provider;
    this.inputs = Object.freeze(data.inputs.map(snapshotInput));
    this.outputs = Object.freeze(data.outputs.map(snapshotOutput));
    this.locktime = data.locktime;
    this.hex = binToHex(data.encodedBytes);
    this.txid = computeTxid(data.encodedBytes);
    this.size = data.encodedBytes.byteLength;

    const totalInputSatoshis = this.inputs.reduce((total, input) => total + input.satoshis, 0n);
    const totalOutputSatoshis = this.outputs.reduce((total, output) => total + output.amount, 0n);
    this.fee = totalInputSatoshis - totalOutputSatoshis;
  }

  /**
   * Spendable outputs of this transaction as `SpendableUtxo` objects (with `txid`, original `vout`,
   * `satoshis`, `lockingBytecode`, and optional `token`). Unspendable `OP_RETURN` outputs are
   * excluded while preserving the original `vout` indices of the remaining outputs.
   */
  get outputsAsUtxos(): SpendableUtxo[] {
    return extractOutputsAsUtxos(this.libauthTransaction, this.txid);
  }

  /**
   * Locally evaluate the transaction against the Bitcoin Cash VM using debug information from the
   * contract artifacts. Throws a descriptive error if any input fails evaluation.
   *
   * @returns The full debug execution trace for each input, indexed by input index.
   * @throws If evaluation fails (e.g. a failing `require` statement).
   */
  debug(): DebugResults {
    return this.evaluateTransaction();
  }

  /**
   * Compute VM resource usage (ops, op cost budget, sigchecks, hash iterations) for each input.
   * Inputs that exceed their op-cost, hashing, or signature check budgets are still measured (up to
   * the maximum achievable with unlocking bytecode padding) and reported against their real limits,
   * together with the additional padding bytes required to fit within budget.
   *
   * @param verbose - When `true`, also prints a formatted table of the results via `console.table`.
   * @returns One entry per input with its VM resource usage metrics.
   * @throws If evaluation fails (e.g. a failing `require`, a non-budget VM limit, or exceeding the
   *   maximum possible budget).
   */
  getVmResourceUsage(verbose: boolean = false): Array<VmResourceUsage> {
    const results = this.evaluateTransaction({ enforceBudgetLimits: false });

    const vmResourceUsage = this.inputs.map((_, index) => {
      const finalState = results[index]?.at(-1);
      const metrics = finalState?.metrics;

      // Should not happen
      if (!metrics) throw new Error('VM resource could not be calculated');

      const unlockingBytecodeLength = finalState.program.transaction.inputs[index].unlockingBytecode.length;
      const requiredPaddingBytes = calculateRequiredPaddingBytes(metrics, unlockingBytecodeLength);

      return { ...metrics, requiredPaddingBytes };
    });

    if (verbose) {
      logVmResourceUsageTable(this.inputs, vmResourceUsage);
    }

    return vmResourceUsage;
  }

  /**
   * Build a Bitauth IDE URI that loads this transaction in the online Bitauth IDE debugger.
   *
   * By default, contract `SignatureTemplate` arguments are embedded as hardcoded signatures so no
   * private keys are exposed. Pass `{ includePrivateKeys: true }` to embed private keys instead,
   * which allows editing contract bytecode in-place in Bitauth IDE while keeping signatures valid.
   *
   * @param options - Optional settings controlling private key inclusion in the generated template.
   * @returns A Bitauth IDE URL for debugging this transaction.
   * @throws If the transaction contains custom unlockers.
   */
  getBitauthUri(options?: BitauthTemplateOptions): string {
    if (options?.includePrivateKeys && this.hasContractSignatureTemplates()) {
      console.warn(
        'WARNING: it is unsafe to use this Bitauth URI when using real private keys as they are included in the transaction template',
      );
    }

    return getBitauthUri(this.getLibauthTemplate(options));
  }

  /**
   * Return the libauth `WalletTemplate` corresponding to this transaction. Useful for exporting
   * the transaction to external libauth-compatible tooling.
   *
   * @param options - Optional settings controlling private key inclusion in the generated template.
   * @returns A libauth `WalletTemplate` describing this transaction.
   * @throws If the transaction contains custom unlockers.
   */
  getLibauthTemplate(options?: BitauthTemplateOptions): WalletTemplate {
    return getLibauthTemplate(this, this.libauthTransaction, options);
  }

  /**
   * Broadcast this transaction via the configured network provider. Before broadcasting, the
   * transaction is evaluated locally so that failing require statements or VM errors surface with
   * descriptive messages.
   *
   * @returns This `BuiltTransaction` instance after broadcast succeeds.
   * @throws A `FailedTransactionError` if the network rejects the transaction, or any local
   *   evaluation error (e.g. a failing `require` statement).
   */
  async send(): Promise<this> {
    // Debug the transaction locally before sending so any errors are caught early
    this.debug();

    try {
      await this.provider.sendRawTransaction(this.hex);
    } catch (e: any) {
      const reason = e?.error ?? e?.message ?? String(e);
      throw new FailedTransactionError(reason, this.getBitauthUriWithFallback());
    }

    return this;
  }

  /**
   * Return a JSON-safe summary of this transaction, omitting the network provider and unlockers
   * (so private keys inside `SignatureTemplate`s are never serialized into logs). Bigint amounts
   * are formatted as decimal strings and binary `Uint8Array` output scripts as hex strings so
   * plain `JSON.stringify(tx)` succeeds without a custom replacer.
   */
  toJSON(): Record<string, unknown> {
    return {
      txid: this.txid,
      hex: this.hex,
      size: this.size,
      fee: this.fee.toString(),
      locktime: this.locktime,
      inputs: this.inputs.map(({ unlocker: _unlocker, satoshis, token, ...rest }) => ({
        ...rest,
        satoshis: satoshis.toString(),
        ...(token ? { token: serializeTokenForJson(token) } : {}),
      })),
      outputs: this.outputs.map(({ to, amount, token }) => ({
        to: to instanceof Uint8Array ? binToHex(to) : to,
        amount: amount.toString(),
        ...(token ? { token: serializeTokenForJson(token) } : {}),
      })),
    };
  }

  // The libauth representations end up in the results of debug(), so they are created anew on every access.
  // That way changing those results cannot affect this transaction.
  private get libauthTransaction(): LibauthTransaction {
    return decodeTransactionUnsafe(hexToBin(this.hex));
  }

  private get sourceOutputs(): LibauthOutput[] {
    return generateLibauthSourceOutputs(this.inputs);
  }

  private evaluateTransaction(options?: VirtualMachineOptions): DebugResults {
    const contractVersions = this.inputs
      .map((input) => (isContractUnlocker(input.unlocker) ? input.unlocker.contract.artifact.compiler.version : null))
      .filter((version) => version !== null);

    if (!contractVersions.every((version) => semver.satisfies(version, '>=0.11.0', { includePrerelease: true }))) {
      console.warn('For the best debugging experience, please recompile your contract with cashc version 0.11.0 or newer.');
    }

    const vmTarget = this.provider instanceof MockNetworkProvider ? this.provider.vmTarget : DEFAULT_VM_TARGET;
    const vm = createVirtualMachine(vmTarget, options);

    return debugTransaction(this.libauthTransaction, this.sourceOutputs, this.inputs, vm, () =>
      this.getBitauthUriWithFallback(),
    );
  }

  private hasContractSignatureTemplates(): boolean {
    return this.inputs.some(
      (input) =>
        isContractUnlocker(input.unlocker) && input.unlocker.params.some((param) => param instanceof SignatureTemplate),
    );
  }

  // Building the link must not replace the error it is attached to
  private getBitauthUriWithFallback(): string {
    // Avoid catching the expected getLibauthTemplate() error as a generic generation failure
    if (this.inputs.some((input) => !isStandardUnlockableUtxo(input))) {
      return 'not available for transactions that contain custom unlockers';
    }

    try {
      return getBitauthUri(this.getLibauthTemplate());
    } catch {
      return 'Bitauth URI generation failed';
    }
  }
}

const serializeTokenForJson = (token: TokenDetails): Record<string, unknown> => ({
  ...token,
  amount: token.amount.toString(),
});

const snapshotToken = (token: TokenDetails): TokenDetails =>
  Object.freeze({
    ...token,
    ...(token.nft ? { nft: Object.freeze({ ...token.nft }) } : {}),
  });

const snapshotInput = (input: UnlockableUtxo): UnlockableUtxo =>
  Object.freeze({
    ...input,
    ...(input.token ? { token: snapshotToken(input.token) } : {}),
    ...(input.options ? { options: Object.freeze({ ...input.options }) } : {}),
  });

const snapshotOutput = (output: Output): Output =>
  Object.freeze({
    ...output,
    to: output.to instanceof Uint8Array ? new Uint8Array(output.to) : output.to,
    ...(output.token ? { token: snapshotToken(output.token) } : {}),
  });

// Additional unlocking bytecode bytes needed to satisfy the three length-scaled VM limits:
// - op-cost: each byte adds 800 budget and costs 1 to push (net +799 op-cost/byte)
// - hashing: floor(densityControlLength * 0.5) >= hashDigestIterations
// - sigchecks: floor((unlockingBytecodeLength + 60) / 43) >= signatureCheckCount
const calculateRequiredPaddingBytes = (
  metrics: Omit<VmResourceUsage, 'requiredPaddingBytes'>,
  unlockingBytecodeLength: number,
): number => {
  const opCostPadding = Math.ceil((metrics.operationCost - metrics.maximumOperationCost) / 799);
  const hashingPadding = 2 * metrics.hashDigestIterations - metrics.densityControlLength;
  const sigCheckPadding = 43 * metrics.signatureCheckCount - 60 - unlockingBytecodeLength;

  return Math.max(0, opCostPadding, hashingPadding, sigCheckPadding);
};

const logVmResourceUsageTable = (
  inputs: readonly UnlockableUtxo[],
  usages: Array<VmResourceUsage & { evaluatedInstructionCount: number }>,
): void => {
  const formatNumber = (value: number): string => value.toLocaleString('en');
  const formatMetric = (value: number, total: number, withPercentage: boolean = false): string =>
    `${formatNumber(value)} / ${formatNumber(total)}${withPercentage ? ` (${((value / total) * 100).toFixed(0)}%)` : ''}`;
  const hasOverBudgetInput = usages.some((usage) => usage.requiredPaddingBytes > 0);

  const tableData = usages.map((usage, index) => {
    const unlocker = inputs[index].unlocker;
    const inputLabel = isContractUnlocker(unlocker)
      ? `${unlocker.contract.name} - ${unlocker.abiFunction.name}`
      : isP2PKHUnlocker(unlocker)
        ? 'P2PKH Input'
        : 'Custom Input';

    return {
      'Contract - Function': inputLabel,
      Ops: usage.evaluatedInstructionCount,
      'Op Cost Budget Usage': formatMetric(usage.operationCost, usage.maximumOperationCost, true),
      SigChecks: formatMetric(usage.signatureCheckCount, usage.maximumSignatureCheckCount),
      Hashes: formatMetric(usage.hashDigestIterations, usage.maximumHashDigestIterations),
      ...(hasOverBudgetInput ? { 'Required Padding': `${formatNumber(usage.requiredPaddingBytes)} bytes` } : {}),
    };
  });

  console.log('VM Resource usage by inputs:');
  console.table(tableData);
};
