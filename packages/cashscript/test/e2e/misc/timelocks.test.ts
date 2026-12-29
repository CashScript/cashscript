import { compileString } from 'cashc';
import {
  Contract,
  SignatureTemplate,
  ElectrumNetworkProvider,
  MockNetworkProvider,
  FailedRequireError,
  utils,
} from '../../../src/index.js';
import { bobAddress, bobPub, carolPkh, carolPub, carolAddress, carolPriv } from '../../fixture/vars.js';
import { Network, Unlocker } from '../../../src/interfaces.js';
import { utxoComparator, calculateDust, randomUtxo, isNonTokenUtxo } from '../../../src/utils.js';
import p2pkhArtifact from '../../fixture/p2pkh.artifact.js';
import twtArtifact from '../../fixture/transfer_with_timeout.artifact.js';
import { TransactionBuilder } from '../../../src/TransactionBuilder.js';
import { addUtxo, getTxOutputs } from '../../test-util.js';

describe('Timelocks', () => {
  const provider = process.env.TESTS_USE_CHIPNET ? new ElectrumNetworkProvider(Network.CHIPNET) : new MockNetworkProvider();

  let p2pkhInstance: Contract<typeof p2pkhArtifact>;
  let twtInstance: Contract<typeof twtArtifact>;

  beforeAll(async () => {
    // Note: We instantiate the contract with carolPkh to avoid mempool conflicts with other (P2PKH) tests
    p2pkhInstance = new Contract(p2pkhArtifact, [carolPkh], { provider });
    twtInstance = new Contract(twtArtifact, [bobPub, carolPub, 100000n], { provider });
    console.log(p2pkhInstance.tokenAddress);
    console.log(twtInstance.tokenAddress);
    await addUtxo(provider, p2pkhInstance.address, randomUtxo());
    await addUtxo(provider, p2pkhInstance.address, randomUtxo());
    await addUtxo(provider, twtInstance.address, randomUtxo());
    await addUtxo(provider, twtInstance.address, randomUtxo());
    await addUtxo(provider, bobAddress, randomUtxo());
    await addUtxo(provider, bobAddress, randomUtxo());
    await addUtxo(provider, carolAddress, randomUtxo());
    await addUtxo(provider, carolAddress, randomUtxo());
  });

  describe.runIf(Boolean(process.env.TESTS_USE_CHIPNET))('Locktime', () => {
    it('should fail when locktime is higher than current block height', async () => {
      const fee = 1000n;
      const p2pkhUtxos = (await p2pkhInstance.getUtxos()).filter(isNonTokenUtxo).sort(utxoComparator).reverse();

      const amount = p2pkhUtxos[0].satoshis - fee;
      const dustAmount = calculateDust({ to: p2pkhInstance.address, amount });

      if (amount < dustAmount) {
        throw new Error('Not enough funds to send transaction');
      }

      const blockHeight = await provider.getBlockHeight();

      const txPromise = new TransactionBuilder({ provider })
        .addInput(p2pkhUtxos[0], p2pkhInstance.unlock.spend(carolPub, new SignatureTemplate(carolPriv)))
        .addOutput({ to: p2pkhInstance.address, amount })
        .setLocktime(blockHeight + 100)
        .send();

      await expect(txPromise).rejects.toThrow(/non-final transaction/);
    });

    it('should succeed when locktime is lower than current block height', async () => {
      const fee = 1000n;
      const p2pkhUtxos = (await p2pkhInstance.getUtxos()).filter(isNonTokenUtxo).sort(utxoComparator).reverse();

      const amount = p2pkhUtxos[0].satoshis - fee;
      const dustAmount = calculateDust({ to: p2pkhInstance.address, amount });

      if (amount < dustAmount) {
        throw new Error('Not enough funds to send transaction');
      }

      const blockHeight = await provider.getBlockHeight();

      const tx = await new TransactionBuilder({ provider })
        .addInput(p2pkhUtxos[0], p2pkhInstance.unlock.spend(carolPub, new SignatureTemplate(carolPriv)))
        .addOutput({ to: p2pkhInstance.address, amount })
        .setLocktime(blockHeight - 100)
        .send();

      const txOutputs = getTxOutputs(tx);
      expect(txOutputs).toEqual(expect.arrayContaining([{ to: p2pkhInstance.address, amount }]));
    });
  });

  // Note: the mock network does not check the age of the spent UTXO (BIP68), only the contract's this.age checks.
  // These tests are skipped on chipnet, where the network would also require the UTXO to be old enough.
  describe.skipIf(Boolean(process.env.TESTS_USE_CHIPNET))('Sequence numbers', () => {
    const mockProvider = new MockNetworkProvider();
    const artifact = compileString(`
      pragma cashscript ^0.14.0;

      contract RelativeTimelock() {
          function afterBlocks() {
              require(this.age >= 144);
          }

          // 0x4000a9: 169 chunks of 512 seconds
          function afterChunks() {
              require(this.age >= 4194473);
          }
      }
    `);
    const contract = new Contract(artifact, [], { provider: mockProvider });

    const createTransaction = (unlocker: Unlocker, sequence?: number): TransactionBuilder => {
      const utxo = mockProvider.addUtxo(contract.address, randomUtxo());
      return new TransactionBuilder({ provider: mockProvider })
        .addInput(utxo, unlocker, { sequence })
        .addOutput({ to: contract.address, amount: utxo.satoshis - 1000n });
    };

    it('should succeed when the sequence number satisfies this.age in blocks', async () => {
      const sequence = utils.encodeBip68({ blocks: 144 });
      await expect(createTransaction(contract.unlock.afterBlocks(), sequence).send()).resolves.toBeDefined();
    });

    it('should fail when the sequence number is below this.age in blocks', async () => {
      const transaction = createTransaction(contract.unlock.afterBlocks(), utils.encodeBip68({ blocks: 143 }));

      expect(transaction).toFailRequireWith('Failing statement: require(this.age >= 144)');
      await expect(transaction.send()).rejects.toThrow(FailedRequireError);
    });

    it('should fail when the input does not enable a relative timelock', async () => {
      const transaction = createTransaction(contract.unlock.afterBlocks());

      expect(transaction).toFailRequireWith('Failing statement: require(this.age >= 144)');
      await expect(transaction.send()).rejects.toThrow(FailedRequireError);
    });

    it('should succeed when the sequence number satisfies this.age in 512-second chunks', async () => {
      const sequence = utils.encodeBip68({ seconds: 169 * 512 });
      await expect(createTransaction(contract.unlock.afterChunks(), sequence).send()).resolves.toBeDefined();
    });

    it('should fail when the sequence number is below this.age in 512-second chunks', () => {
      const transaction = createTransaction(contract.unlock.afterChunks(), utils.encodeBip68({ seconds: 168 * 512 }));
      expect(transaction).toFailRequireWith('Failing statement: require(this.age >= 4194473)');
    });

    it('should fail when the sequence number uses a different type than this.age', () => {
      const blocksTransaction = createTransaction(contract.unlock.afterBlocks(), utils.encodeBip68({ seconds: 512000 }));
      expect(blocksTransaction).toFailRequireWith('Failing statement: require(this.age >= 144)');

      const chunksTransaction = createTransaction(contract.unlock.afterChunks(), utils.encodeBip68({ blocks: 1000 }));
      expect(chunksTransaction).toFailRequireWith('Failing statement: require(this.age >= 4194473)');
    });

    it('should reject a sequence number that sets bits ignored by BIP68', () => {
      // 30 days in seconds, which the network would read as 36096 blocks
      expect(() => createTransaction(contract.unlock.afterBlocks(), 2592000)).toThrow(
        'Sequence number 2592000 enables a relative timelock but sets bits that BIP68 ignores',
      );
    });
  });
});
