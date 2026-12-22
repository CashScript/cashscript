import { binToHex, isHex } from '@bitauth/libauth';
import { Network, type NetworkProvider, type SpendableUtxo } from 'cashscript';
import { ChaingraphClient, type ChaingraphNetwork, type ChaingraphUtxo } from 'chaingraph-ts';
import { classifyBroadcastError } from './errors.js';

/**
 * A CashScript `NetworkProvider` backed by a Chaingraph instance.
 */
export default class ChaingraphNetworkProvider implements NetworkProvider {
  /** The Chaingraph client, for custom GraphQL queries and subscriptions. */
  readonly client: ChaingraphClient;

  /**
   * @param network - The BCH network to use.
   * @param urlOrClient - The GraphQL URL of a Chaingraph instance, or a pre-configured `ChaingraphClient`.
   *   A pre-configured client must select the node for `network` itself, if its instance indexes several networks.
   */
  constructor(
    public readonly network: Network,
    urlOrClient: string | ChaingraphClient,
  ) {
    this.client =
      typeof urlOrClient === 'string'
        ? new ChaingraphClient(urlOrClient, { network: toChaingraphNetwork(network) })
        : urlOrClient;
  }

  async getUtxos(address: string): Promise<SpendableUtxo[]> {
    const utxos = await this.client.getUtxosForAddress(address);
    return utxos.map(toSpendableUtxo);
  }

  async getUtxosForLockingBytecode(lockingBytecode: Uint8Array | string): Promise<SpendableUtxo[]> {
    if (typeof lockingBytecode === 'string' && !isHex(lockingBytecode)) {
      throw new Error(`Invalid locking bytecode: ${lockingBytecode} is not a valid hex string`);
    }

    const lockingBytecodeHex = typeof lockingBytecode === 'string' ? lockingBytecode : binToHex(lockingBytecode);
    const utxos = await this.client.getUtxosForLockingBytecode(lockingBytecodeHex);
    return utxos.map(toSpendableUtxo);
  }

  async getBlockHeight(): Promise<number> {
    const height = await this.client.getBlockHeight();
    if (height === undefined) throw new Error('Chaingraph instance has not indexed any blocks');
    return height;
  }

  async getRawTransaction(txid: string): Promise<string> {
    const transaction = await this.client.getRawTransaction(txid);
    if (transaction === undefined) throw new Error(`Transaction ${txid} not found`);
    return transaction;
  }

  async sendRawTransaction(txHex: string): Promise<string> {
    const { send_transaction: result } = await this.client.sendRawTransaction(txHex);

    // Chaingraph reports a rejected transaction in the result, not as a failed request
    if (!result.validation_success) {
      throw classifyBroadcastError(result.validation_error_message ?? 'Transaction validation failed');
    }

    if (!result.transmission_success || !result.transaction_hash) {
      throw new Error(result.transmission_error_message ?? 'Transaction could not be transmitted');
    }

    return result.transaction_hash;
  }
}

function toChaingraphNetwork(network: Network): ChaingraphNetwork {
  switch (network) {
    case Network.MAINNET:
      return 'mainnet';
    case Network.CHIPNET:
      return 'chipnet';
    case Network.REGTEST:
      return 'regtest';
    default:
      throw new Error(`Unsupported network: ${network}. Pass a ChaingraphClient with a nodeName instead`);
  }
}

function toSpendableUtxo(utxo: ChaingraphUtxo): SpendableUtxo {
  return {
    txid: utxo.transaction_hash,
    vout: Number(utxo.output_index),
    satoshis: BigInt(utxo.value_satoshis),
    lockingBytecode: utxo.locking_bytecode,
    token: toTokenDetails(utxo),
  };
}

function toTokenDetails(utxo: ChaingraphUtxo): SpendableUtxo['token'] {
  if (!utxo.token_category) return undefined;

  const token = { category: utxo.token_category, amount: BigInt(utxo.fungible_token_amount ?? 0) };
  if (!utxo.nonfungible_token_capability) return token;

  // The capability decides whether there is an NFT, because an NFT can have an empty commitment
  const nft = { capability: utxo.nonfungible_token_capability, commitment: utxo.nonfungible_token_commitment ?? '' };
  return { ...token, nft };
}
