import {
  Network,
  NetworkProviderAbsoluteTimelockError,
  NetworkProviderMempoolConflictError,
  NetworkProviderMissingInputsError,
  NetworkProviderRelativeTimelockError,
  NetworkProviderTransactionAlreadySubmittedError,
} from 'cashscript';
import { ChaingraphClient, type ChaingraphUtxo } from 'chaingraph-ts';
import { ChaingraphNetworkProvider } from '../src/index.js';

type BroadcastResult = Awaited<ReturnType<ChaingraphClient['sendRawTransaction']>>['send_transaction'];

const URL = 'http://localhost/v1/graphql';
const TXID = '11'.repeat(32);
const CATEGORY = '22'.repeat(32);
const LOCKING_BYTECODE = `aa20${'33'.repeat(32)}87`;

const BCH_UTXO: ChaingraphUtxo = {
  transaction_hash: TXID,
  output_index: '1',
  value_satoshis: '2100000000000000',
  locking_bytecode: LOCKING_BYTECODE,
  token_category: null,
  fungible_token_amount: null,
  nonfungible_token_commitment: null,
  nonfungible_token_capability: null,
};

const EXPECTED_BCH_UTXO = {
  txid: TXID,
  vout: 1,
  satoshis: 2100000000000000n,
  lockingBytecode: LOCKING_BYTECODE,
};

const BROADCAST_SUCCESS = {
  transaction_hash: TXID,
  validation_error_message: null,
  validation_success: true,
  transmission_error_message: null,
  transmission_success: true,
};

describe('ChaingraphNetworkProvider', () => {
  let client: ChaingraphClient;
  let provider: ChaingraphNetworkProvider;

  beforeEach(() => {
    client = new ChaingraphClient(URL);
    provider = new ChaingraphNetworkProvider(Network.CHIPNET, client);
  });

  describe('constructor', () => {
    it('should select the node for the network when passing a URL', () => {
      expect(new ChaingraphNetworkProvider(Network.CHIPNET, URL).client.options.network).toBe('chipnet');
      expect(new ChaingraphNetworkProvider(Network.MAINNET, URL).client.options.network).toBe('mainnet');
    });

    it('should use a pre-configured client as is', () => {
      expect(provider.client).toBe(client);
    });

    it('should throw for a network that Chaingraph node names cannot distinguish', () => {
      expect(() => new ChaingraphNetworkProvider(Network.TESTNET4, URL)).toThrow('Unsupported network: testnet4');
    });
  });

  describe('getUtxosForLockingBytecode()', () => {
    const getUtxo = async (utxo: Partial<ChaingraphUtxo>): Promise<unknown> => {
      vi.spyOn(client, 'getUtxosForLockingBytecode').mockResolvedValue([{ ...BCH_UTXO, ...utxo }]);
      const [result] = await provider.getUtxosForLockingBytecode(LOCKING_BYTECODE);
      return result;
    };

    it('should convert a UTXO without tokens', async () => {
      expect(await getUtxo({})).toEqual(EXPECTED_BCH_UTXO);
    });

    it('should convert a UTXO with only fungible tokens', async () => {
      const utxo = await getUtxo({ token_category: CATEGORY, fungible_token_amount: '9223372036854775807' });
      expect(utxo).toEqual({ ...EXPECTED_BCH_UTXO, token: { category: CATEGORY, amount: 9223372036854775807n } });
    });

    it('should convert a UTXO with an NFT', async () => {
      const utxo = await getUtxo({
        token_category: CATEGORY,
        fungible_token_amount: '0',
        nonfungible_token_capability: 'mutable',
        nonfungible_token_commitment: 'abcd',
      });
      const nft = { capability: 'mutable', commitment: 'abcd' };
      expect(utxo).toEqual({ ...EXPECTED_BCH_UTXO, token: { category: CATEGORY, amount: 0n, nft } });
    });

    it.each(['', null])('should keep an NFT with an empty commitment (%j)', async (commitment) => {
      const utxo = await getUtxo({
        token_category: CATEGORY,
        nonfungible_token_capability: 'minting',
        nonfungible_token_commitment: commitment,
      });
      const nft = { capability: 'minting', commitment: '' };
      expect(utxo).toEqual({ ...EXPECTED_BCH_UTXO, token: { category: CATEGORY, amount: 0n, nft } });
    });

    it('should accept a Uint8Array', async () => {
      const spy = vi.spyOn(client, 'getUtxosForLockingBytecode').mockResolvedValue([]);
      await provider.getUtxosForLockingBytecode(Uint8Array.from([0x51, 0xab]));
      expect(spy).toHaveBeenCalledWith('51ab');
    });

    it('should reject invalid hex', async () => {
      await expect(provider.getUtxosForLockingBytecode('0x51')).rejects.toThrow('not a valid hex string');
    });
  });

  it('should get the UTXOs for an address', async () => {
    const spy = vi.spyOn(client, 'getUtxosForAddress').mockResolvedValue([BCH_UTXO]);
    expect(await provider.getUtxos('bchtest:address')).toEqual([EXPECTED_BCH_UTXO]);
    expect(spy).toHaveBeenCalledWith('bchtest:address');
  });

  describe('getBlockHeight()', () => {
    it('should return the block height', async () => {
      vi.spyOn(client, 'getBlockHeight').mockResolvedValue(0);
      expect(await provider.getBlockHeight()).toBe(0);
    });

    it('should throw when no blocks are indexed', async () => {
      vi.spyOn(client, 'getBlockHeight').mockResolvedValue(undefined);
      await expect(provider.getBlockHeight()).rejects.toThrow('has not indexed any blocks');
    });
  });

  describe('getRawTransaction()', () => {
    it('should return the transaction hex', async () => {
      vi.spyOn(client, 'getRawTransaction').mockResolvedValue('0200');
      expect(await provider.getRawTransaction(TXID)).toBe('0200');
    });

    it('should throw when the transaction does not exist', async () => {
      vi.spyOn(client, 'getRawTransaction').mockResolvedValue(undefined);
      await expect(provider.getRawTransaction(TXID)).rejects.toThrow(`Transaction ${TXID} not found`);
    });
  });

  describe('sendRawTransaction()', () => {
    const send = async (result: Partial<BroadcastResult>): Promise<string> => {
      const send_transaction = { ...BROADCAST_SUCCESS, ...result };
      vi.spyOn(client, 'sendRawTransaction').mockResolvedValue({ send_transaction });
      return provider.sendRawTransaction('0200');
    };

    it('should return the transaction ID', async () => {
      expect(await send({})).toBe(TXID);
    });

    it.each([
      ['bad-txns-inputs-missingorspent', NetworkProviderMissingInputsError],
      ['txn-mempool-conflict', NetworkProviderMempoolConflictError],
      ['txn-already-in-mempool', NetworkProviderTransactionAlreadySubmittedError],
      ['bad-txns-nonfinal', NetworkProviderAbsoluteTimelockError],
      ['non-BIP68-final', NetworkProviderRelativeTimelockError],
    ])('should throw the matching error for %s', async (message, ErrorClass) => {
      const result = send({ validation_success: false, validation_error_message: `Rejected: ${message} (code 16)` });
      await expect(result).rejects.toThrow(ErrorClass);
    });

    it('should throw the original message for another validation error', async () => {
      const result = send({ validation_success: false, validation_error_message: 'dust' });
      await expect(result).rejects.toThrow('dust');
    });

    it('should throw when the transaction is valid but not transmitted', async () => {
      const result = send({ transmission_success: false, transmission_error_message: 'node is offline' });
      await expect(result).rejects.toThrow('node is offline');
    });
  });
});
