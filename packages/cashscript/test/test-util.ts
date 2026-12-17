import {
  lockingBytecodeToCashAddress,
  hexToBin,
  Transaction,
  binToHex,
  createCompiler,
  decodeTransactionUnsafe,
  walletTemplateToCompilerConfiguration,
  WalletTemplate,
} from '@bitauth/libauth';
import PQueue from 'p-queue';
import pRetry from 'p-retry';
import { Output, Network, SpendableUtxo, Utxo, VmTarget } from '../src/interfaces.js';
import { network as defaultNetwork, funderAddress, funderPriv, alicePriv, bobPriv, carolPriv } from './fixture/vars.js';
import { addressToLockScript, getNetworkPrefix, isNonTokenUtxo, libauthOutputToCashScriptOutput } from '../src/utils.js';
import { utxoComparator } from '../src/utils.js';
import MockNetworkProvider from '../src/network/MockNetworkProvider.js';
import NetworkProvider from '../src/network/NetworkProvider.js';
import SignatureTemplate from '../src/SignatureTemplate.js';
import { BuiltTransaction } from '../src/BuiltTransaction.js';
import { TransactionBuilder } from '../src/TransactionBuilder.js';
import { DebugResults } from '../src/debugging.js';
import { FailedTransactionError } from '../src/Errors.js';
import { getBitauthUri } from '../src/libauth-template/LibauthTemplate.js';
import { createVirtualMachine } from '../src/libauth-template/virtual-machine.js';

export function getTxOutputs(tx: Transaction | BuiltTransaction, network: Network = defaultNetwork): Output[] {
  const libauthTx = tx instanceof BuiltTransaction ? decodeTransactionUnsafe(hexToBin(tx.hex)) : tx;

  return libauthTx.outputs.map((o) => {
    const OP_RETURN = '6a';
    const scriptHex = binToHex(o.lockingBytecode);

    if (scriptHex.startsWith(OP_RETURN)) {
      return { to: hexToBin(scriptHex), amount: 0n };
    }

    const prefix = getNetworkPrefix(network);
    const cashscriptOutput = libauthOutputToCashScriptOutput(o);
    const hasTokens = Boolean(cashscriptOutput.token);
    const result = lockingBytecodeToCashAddress({ bytecode: hexToBin(scriptHex), prefix, tokenSupport: hasTokens });
    if (typeof result === 'string') throw new Error(result);

    return {
      to: result.address,
      amount: o.valueSatoshis,
      token: cashscriptOutput.token,
    };
  });
}

export function getLargestUtxo<U extends Utxo>(utxos: U[]): U {
  return [...utxos].sort(utxoComparator).reverse()[0];
}

// concurrency: 1 serializes calls so they don't race on funder UTXOs.
// intervalCap/interval rate-limits starts so the electrum server has time to index each
// transaction before the next one tries to spend the funder's change UTXO.
const liveAddUtxoQueue = new PQueue({ concurrency: 1, interval: 3000, intervalCap: 1, strict: true });

// Adds a UTXO to the given address on any network provider:
// - On MockNetworkProvider, the UTXO is inserted directly into the mock UTXO set.
// - On live providers (e.g. ElectrumNetworkProvider for chipnet), a real transaction is
//   constructed and broadcast from the `funderPriv` exported by `fixture/vars.ts`, creating
//   the UTXO on-chain. The returned UTXO contains the real txid/vout from the broadcast
//   transaction.
// Token UTXOs are only supported on MockNetworkProvider.
export async function addUtxo(provider: NetworkProvider, address: string, utxo: Utxo): Promise<SpendableUtxo> {
  if (provider instanceof MockNetworkProvider) {
    return provider.addUtxo(address, utxo);
  }

  if (utxo.token) {
    throw new Error('addUtxo: creating token UTXOs on a live network is not supported');
  }

  // Serialize all live addUtxo calls through a single-slot queue. Parallel calls would
  // otherwise race to fetch and spend the same funder UTXO, causing txn-mempool-conflict.
  // As a fallback, p-retry retries up to 10 times on mempool conflicts if one still slips
  // through (e.g. the electrum server hadn't yet indexed the previous change UTXO).
  const result = await liveAddUtxoQueue.add(() =>
    pRetry(() => sendLiveAddUtxo(provider, address, utxo), { shouldRetry: ({ error }) => isMempoolConflictError(error) }),
  );
  if (!result) throw new Error('addUtxo: live queue returned no result');
  return result;
}

function isMempoolConflictError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('txn-mempool-conflict') || message.includes('mempool conflict');
}

async function sendLiveAddUtxo(provider: NetworkProvider, address: string, utxo: Utxo): Promise<SpendableUtxo> {
  const funderUtxos = (await provider.getUtxos(funderAddress)).filter(isNonTokenUtxo).sort(utxoComparator).reverse();

  const { utxos: selected } = gatherUtxos(funderUtxos, { amount: utxo.satoshis, fee: 2000n });

  const tx = await new TransactionBuilder({ provider })
    .addInputs(selected, new SignatureTemplate(funderPriv).unlockP2PKH())
    .addOutput({ to: address, amount: utxo.satoshis })
    .addBchChangeOutputIfNeeded({ to: funderAddress, feeRate: 1.0 })
    .build()
    .send();

  return {
    txid: tx.txid,
    vout: 0,
    satoshis: utxo.satoshis,
    lockingBytecode: binToHex(addressToLockScript(address)),
  };
}

export function gatherUtxos<U extends Utxo>(
  utxos: U[],
  options?: { amount?: bigint; fee?: bigint },
): { utxos: U[]; total: bigint; changeAmount: bigint } {
  const targetUtxos: U[] = [];
  let total = 0n;

  // 1000 for fees
  const { amount = 0n, fee = 1000n } = options ?? {};

  const minChangeAmount = 1000n;

  for (const utxo of utxos) {
    if (total - fee - minChangeAmount > amount) break;
    total += utxo.satoshis;
    targetUtxos.push(utxo);
  }

  const changeAmount = total - amount - fee;

  if (changeAmount < minChangeAmount) {
    throw new Error('Not enough funds to cover transaction');
  }

  return {
    utxos: targetUtxos,
    total,
    changeAmount,
  };
}

// Verifies that a generated WalletTemplate does not embed any private keys or Key variables.
export function expectNoPrivateKeysInTemplate(template: WalletTemplate): void {
  const serialized = JSON.stringify(template);
  for (const privKey of [alicePriv, bobPriv, carolPriv]) {
    expect(serialized).not.toContain(binToHex(privKey));
  }
  expect(serialized).not.toContain('"type":"Key"');
  expect(serialized).not.toContain('"privateKeys"');
}

// Verifies that direct VM debugging produces the same traces and pass/fail outcomes as
// evaluating every scenario compiled from the generated libauth WalletTemplate.
export function expectSameDebugOutcomeAsTemplate(transaction: BuiltTransaction): void {
  const template = transaction.getLibauthTemplate();
  const templateResults = evaluateTemplateScenarios(template);

  if (!templateResults) {
    expect(() => transaction.debug()).toThrow(FailedTransactionError);
    expect(() => transaction.debug()).toThrow(getBitauthUri(template));
    return;
  }

  expect(transaction.debug()).toEqual(templateResults);
}

function evaluateTemplateScenarios(template: WalletTemplate): DebugResults | undefined {
  const compiler = createCompiler(walletTemplateToCompilerConfiguration(template));
  const vm = createVirtualMachine(template.supported[0] as VmTarget);
  const scenarios = Object.entries(template.scripts).flatMap(([unlockingScriptId, script]) =>
    'unlocks' in script ? (script.passes ?? []).map((scenarioId) => ({ unlockingScriptId, scenarioId })) : [],
  );

  const results: DebugResults = [];
  for (const { unlockingScriptId, scenarioId } of scenarios) {
    const generated = compiler.generateScenario({ debug: true, unlockingScriptId, scenarioId });
    if (typeof generated === 'string' || typeof generated.scenario === 'string') return undefined;

    const steps = vm.debug(generated.scenario.program);
    const lastStep = steps.at(-1);
    if (!lastStep || lastStep.error || vm.stateSuccess(lastStep) !== true) return undefined;

    results.push(steps);
  }

  return results;
}
