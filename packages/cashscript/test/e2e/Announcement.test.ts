import { Contract, ElectrumNetworkProvider, MockNetworkProvider, Network, TransactionBuilder } from '../../src/index.js';
import { addUtxo, getLargestUtxo, getTxOutputs } from '../test-util.js';
import { FailedRequireError } from '../../src/Errors.js';
import { createOpReturnOutput, randomUtxo } from '../../src/utils.js';
import { aliceAddress } from '../fixture/vars.js';
import artifact from '../fixture/announcement.artifact.js';

describe('Announcement', () => {
  const provider = process.env.TESTS_USE_CHIPNET ? new ElectrumNetworkProvider(Network.CHIPNET) : new MockNetworkProvider();

  const announcement = new Contract(artifact, [], { provider });
  const minerFee = 1000n;

  beforeAll(async () => {
    console.log(announcement.address);
    await addUtxo(provider, announcement.address, randomUtxo());
  });

  describe('send', () => {
    it('should fail when trying to spend multiple contract inputs', async () => {
      // given
      const str = 'A contract may not injure a human being or, through inaction, allow a human being to come to harm.';
      // Two contract UTXOs of equal value, which would both be satisfied by the same change output
      const contractUtxos = [
        await addUtxo(provider, announcement.address, randomUtxo({ satoshis: 100_000n })),
        await addUtxo(provider, announcement.address, randomUtxo({ satoshis: 100_000n })),
      ];
      const changeAmount = contractUtxos[0].satoshis - minerFee;

      // when
      const txPromise = new TransactionBuilder({ provider })
        .addInput(contractUtxos[0], announcement.unlock.announce())
        .addInput(contractUtxos[1], announcement.unlock.announce())
        .addOutput(createOpReturnOutput(['0x6d02', str]))
        .addOutput({ to: announcement.address, amount: changeAmount })
        .addOutput({ to: aliceAddress, amount: changeAmount })
        .build()
        .send();

      // then
      await expect(txPromise).rejects.toThrow(FailedRequireError);
      await expect(txPromise).rejects.toThrow(
        'Announcement.cash:11 Require statement failed at input 0 in contract Announcement.cash at line 11.',
      );
      await expect(txPromise).rejects.toThrow('Failing statement: require(tx.inputs.length == 1)');
    });

    it('should fail when trying to send money ', async () => {
      // given
      const to = announcement.address;
      const amount = 1000n;
      const contractUtxo = getLargestUtxo(await announcement.getUtxos());

      // when
      const txPromise = new TransactionBuilder({ provider })
        .addInput(contractUtxo, announcement.unlock.announce())
        .addOutput({ to, amount })
        .build()
        .send();

      // then
      await expect(txPromise).rejects.toThrow(FailedRequireError);
      await expect(txPromise).rejects.toThrow(
        'Announcement.cash:20 Require statement failed at input 0 in contract Announcement.cash at line 20.',
      );
      await expect(txPromise).rejects.toThrow('Failing statement: require(tx.outputs[0].value == 0)');
    });

    it('should fail when trying to announce incorrect announcement', async () => {
      // given
      const str = 'A contract may injure a human being and, through inaction, allow a human being to come to harm.';
      const contractUtxo = getLargestUtxo(await announcement.getUtxos());

      // when
      const txPromise = new TransactionBuilder({ provider })
        .addInput(contractUtxo, announcement.unlock.announce())
        .addOutput(createOpReturnOutput(['0x6d02', str]))
        .build()
        .send();

      // then
      await expect(txPromise).rejects.toThrow(FailedRequireError);
      await expect(txPromise).rejects.toThrow(
        'Announcement.cash:21 Require statement failed at input 0 in contract Announcement.cash at line 21.',
      );
      await expect(txPromise).rejects.toThrow('Failing statement: require(tx.outputs[0].lockingBytecode == announcement)');
    });

    it('should fail when sending incorrect amount of change', async () => {
      // given
      const str = 'A contract may not injure a human being or, through inaction, allow a human being to come to harm.';
      const contractUtxo = getLargestUtxo(await announcement.getUtxos());
      const changeAmount = contractUtxo.satoshis - minerFee;
      const incorrectChangeAmount = BigInt(Math.floor(Number(changeAmount) * 0.8));

      // when
      const txPromise = new TransactionBuilder({ provider })
        .addInput(contractUtxo, announcement.unlock.announce())
        .addOutput(createOpReturnOutput(['0x6d02', str]))
        .addOutput({ to: announcement.address, amount: incorrectChangeAmount })
        .build()
        .send();

      // then
      await expect(txPromise).rejects.toThrow(FailedRequireError);
      await expect(txPromise).rejects.toThrow(
        'Announcement.cash:29 Require statement failed at input 0 in contract Announcement.cash at line 29.',
      );
      await expect(txPromise).rejects.toThrow('Failing statement: require(tx.outputs[1].value == changeAmount)');
    });

    it('should fail when sending the correct change amount to an incorrect address', async () => {
      // given
      const str = 'A contract may not injure a human being or, through inaction, allow a human being to come to harm.';
      const contractUtxo = getLargestUtxo(await announcement.getUtxos());
      const changeAmount = contractUtxo.satoshis - minerFee;

      // when
      const txPromise = new TransactionBuilder({ provider })
        .addInput(contractUtxo, announcement.unlock.announce())
        .addOutput(createOpReturnOutput(['0x6d02', str]))
        .addOutput({ to: aliceAddress, amount: changeAmount })
        .build()
        .send();

      // then
      await expect(txPromise).rejects.toThrow(FailedRequireError);
      await expect(txPromise).rejects.toThrow(
        'Announcement.cash:28 Require statement failed at input 0 in contract Announcement.cash at line 28.',
      );
      await expect(txPromise).rejects.toThrow(
        'Failing statement: require(tx.outputs[1].lockingBytecode == tx.inputs[this.activeInputIndex].lockingBytecode)',
      );
    });

    it('should succeed when announcing correct announcement', async () => {
      // given
      const str = 'A contract may not injure a human being or, through inaction, allow a human being to come to harm.';
      const contractUtxo = getLargestUtxo(await announcement.getUtxos());
      const changeAmount = contractUtxo.satoshis - minerFee;

      // when
      const tx = await new TransactionBuilder({ provider })
        .addInput(contractUtxo, announcement.unlock.announce())
        .addOutput(createOpReturnOutput(['0x6d02', str]))
        .addOutput({ to: announcement.address, amount: changeAmount })
        .build()
        .send();

      // then
      const txOutputs = getTxOutputs(tx);
      expect(txOutputs).toEqual(expect.arrayContaining([createOpReturnOutput(['0x6d02', str])]));
    });
  });
});
