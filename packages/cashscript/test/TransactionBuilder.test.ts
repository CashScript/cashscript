import { binToHex, decodeTransactionUnsafe, hexToBin, stringify } from '@bitauth/libauth';
import { compileString } from 'cashc';
import {
  Contract,
  SignatureTemplate,
  ElectrumNetworkProvider,
  MockNetworkProvider,
  placeholderP2PKHUnlocker,
  placeholderPublicKey,
  placeholderSignature,
} from '../src/index.js';
import {
  bobAddress,
  bobPub,
  bobPriv,
  carolPkh,
  carolPub,
  carolAddress,
  carolPriv,
  bobTokenAddress,
  aliceAddress,
  aliceTokenAddress,
  carolTokenAddress,
  alicePriv,
} from './fixture/vars.js';
import { Network, SignatureAlgorithm, SighashType, SpendableUtxo, Utxo } from '../src/interfaces.js';
import {
  utxoComparator,
  calculateDust,
  randomUtxo,
  randomToken,
  isNonTokenUtxo,
  isFungibleTokenUtxo,
  addressToLockScript,
} from '../src/utils.js';
import p2pkhArtifact from './fixture/p2pkh.artifact.js';
import twtArtifact from './fixture/transfer_with_timeout.artifact.js';
import { TransactionBuilder } from '../src/TransactionBuilder.js';
import { addUtxo, getTxOutputs } from './test-util.js';
import { generateWcTransactionObjectFixture } from './fixture/walletconnect/fixtures.js';
import {
  FailedTransactionError,
  InputMissingLockingBytecodeError,
  InsufficientFundsError,
  OutputBchChangeLockedError,
  OutputTokenChangeLockedError,
  TokensToNonTokenAddressError,
  UnlockerLockingBytecodeMismatchError,
} from '../src/Errors.js';
import { FailingMockNetworkProvider } from '../src/network/MockNetworkProvider.js';

describe('Transaction Builder', () => {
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
    await addUtxo(provider, p2pkhInstance.address, randomUtxo({ token: randomToken() }));
    await addUtxo(provider, twtInstance.address, randomUtxo());
    await addUtxo(provider, twtInstance.address, randomUtxo());
    await addUtxo(provider, aliceAddress, randomUtxo());
    await addUtxo(provider, aliceAddress, randomUtxo());
    await addUtxo(provider, bobAddress, randomUtxo());
    await addUtxo(provider, bobAddress, randomUtxo());
    await addUtxo(provider, carolAddress, randomUtxo());
    await addUtxo(provider, carolAddress, randomUtxo());
  });

  describe('test TransactionBuilder.build', () => {
    it('should build a transaction that can spend from 2 different contracts and P2PKH + OP_RETURN', async () => {
      const fee = 1000n;

      const carolUtxos = (await provider.getUtxos(carolAddress)).filter(isNonTokenUtxo).sort(utxoComparator).reverse();
      const p2pkhUtxos = (await p2pkhInstance.getUtxos()).filter(isNonTokenUtxo).sort(utxoComparator).reverse();
      const twtUtxos = (await twtInstance.getUtxos()).filter(isNonTokenUtxo).sort(utxoComparator).reverse();

      const change = carolUtxos[0].satoshis - fee;
      const dustAmount = calculateDust({ to: carolAddress, amount: change });

      const outputs = [
        { to: p2pkhInstance.address, amount: p2pkhUtxos[0].satoshis },
        { to: twtInstance.address, amount: twtUtxos[0].satoshis },
        ...(change > dustAmount ? [{ to: carolAddress, amount: change }] : []),
      ];

      if (change < 0) {
        throw new Error('Not enough funds to send transaction');
      }

      const tx = new TransactionBuilder({ provider })
        .addInput(p2pkhUtxos[0], p2pkhInstance.unlock.spend(carolPub, new SignatureTemplate(carolPriv)))
        .addInput(twtUtxos[0], twtInstance.unlock.transfer(new SignatureTemplate(carolPriv)))
        .addInput(carolUtxos[0], new SignatureTemplate(carolPriv).unlockP2PKH())
        .addOpReturnOutput(['Hello new transaction builder'])
        .addOutputs(outputs)
        .build();

      const txOutputs = getTxOutputs(decodeTransactionUnsafe(hexToBin(tx)));
      expect(txOutputs).toEqual(expect.arrayContaining(outputs));
    });

    it('should fail when fee is higher than maximumFeeSatoshis', async () => {
      const fee = 2000n;
      const maximumFeeSatoshis = 1000n;
      const p2pkhUtxos = (await p2pkhInstance.getUtxos()).filter(isNonTokenUtxo).sort(utxoComparator).reverse();

      const amount = p2pkhUtxos[0].satoshis - fee;
      const dustAmount = calculateDust({ to: p2pkhInstance.address, amount });

      if (amount < dustAmount) {
        throw new Error('Not enough funds to send transaction');
      }

      expect(() => {
        new TransactionBuilder({ provider, maximumFeeSatoshis })
          .addInput(p2pkhUtxos[0], p2pkhInstance.unlock.spend(carolPub, new SignatureTemplate(carolPriv)))
          .addOutput({ to: p2pkhInstance.address, amount })
          .build();
      }).toThrow(`Transaction fee of ${fee} is higher than max fee of ${maximumFeeSatoshis}`);
    });

    it('should succeed when fee is lower than maximumFeeSatoshis', async () => {
      const fee = 1000n;
      const maximumFeeSatoshis = 2000n;
      const p2pkhUtxos = (await p2pkhInstance.getUtxos()).filter(isNonTokenUtxo).sort(utxoComparator).reverse();

      const amount = p2pkhUtxos[0].satoshis - fee;
      const dustAmount = calculateDust({ to: p2pkhInstance.address, amount });

      if (amount < dustAmount) {
        throw new Error('Not enough funds to send transaction');
      }

      const tx = new TransactionBuilder({ provider, maximumFeeSatoshis })
        .addInput(p2pkhUtxos[0], p2pkhInstance.unlock.spend(carolPub, new SignatureTemplate(carolPriv)))
        .addOutput({ to: p2pkhInstance.address, amount })
        .build();

      expect(tx).toBeDefined();
    });

    it('should fail when fee per byte is higher than maximumFeeSatsPerByte', async () => {
      const fee = 2000n;
      const maximumFeeSatsPerByte = 1.0;
      const p2pkhUtxos = (await p2pkhInstance.getUtxos()).filter(isNonTokenUtxo).sort(utxoComparator).reverse();

      const amount = p2pkhUtxos[0].satoshis - fee;
      const dustAmount = calculateDust({ to: p2pkhInstance.address, amount });

      if (amount < dustAmount) {
        throw new Error('Not enough funds to send transaction');
      }

      expect(() => {
        new TransactionBuilder({ provider, maximumFeeSatsPerByte })
          .addInput(p2pkhUtxos[0], p2pkhInstance.unlock.spend(carolPub, new SignatureTemplate(carolPriv)))
          .addOutput({ to: p2pkhInstance.address, amount })
          .build();
      }).toThrow(`Transaction fee per byte of 9.05 is higher than max fee per byte of ${maximumFeeSatsPerByte}`);
    });

    it('should succeed when fee per byte is lower than maximumFeeSatsPerByte', async () => {
      const fee = 1000n;
      const maximumFeeSatsPerByte = 10.0;
      const p2pkhUtxos = (await p2pkhInstance.getUtxos()).filter(isNonTokenUtxo).sort(utxoComparator).reverse();

      const amount = p2pkhUtxos[0].satoshis - fee;
      const dustAmount = calculateDust({ to: p2pkhInstance.address, amount });

      if (amount < dustAmount) {
        throw new Error('Not enough funds to send transaction');
      }

      const tx = new TransactionBuilder({ provider, maximumFeeSatsPerByte })
        .addInput(p2pkhUtxos[0], p2pkhInstance.unlock.spend(carolPub, new SignatureTemplate(carolPriv)))
        .addOutput({ to: p2pkhInstance.address, amount })
        .build();

      expect(tx).toBeDefined();
    });

    it('should fail when fee per byte is lower than 1, even when it rounds to 1', async () => {
      const mockProvider = new MockNetworkProvider();
      const utxo = mockProvider.addUtxo(carolAddress, randomUtxo({ satoshis: 100_000n }));
      const createTransaction = (fee: bigint): TransactionBuilder =>
        new TransactionBuilder({ provider: mockProvider })
          .addInput(utxo, new SignatureTemplate(carolPriv).unlockP2PKH())
          .addOutput({ to: carolAddress, amount: 100_000n - fee })
          .addOpReturnOutput([`0x${'00'.repeat(100)}`]);
      const buildWithFee = (fee: bigint): string => createTransaction(fee).build();

      // The OP_RETURN output makes the transaction large enough that a fee of (size - 1) satoshis is just below
      // 1 sat/byte, but rounds to 1.00, which previously passed the minimum fee check
      const size = createTransaction(0n).getTransactionSize();
      expect(Number(size - 1n) / Number(size)).toBeGreaterThan(0.995);

      expect(() => buildWithFee(size - 1n)).toThrow(/Transaction fee per byte of 0\.99 is lower than the standard minimum/);
      expect(() => buildWithFee(size)).not.toThrow();
    });

    it('should fail when an OP_RETURN chunk is not valid hex', async () => {
      const builder = new TransactionBuilder({ provider });

      expect(() => builder.addOpReturnOutput(['0xabc'])).toThrow(
        "OP_RETURN chunk should be a valid hex string with an even number of digits, found '0xabc'",
      );
      expect(() => builder.addOpReturnOutput(['0xzz'])).toThrow("found '0xzz'");
      expect(() => builder.addOpReturnOutput(['0x', '0xABCD', 'abc'])).not.toThrow();
    });

    // TODO: Consider improving error messages checked below to also include the input/output index

    it('should fail when trying to send to invalid address', async () => {
      const p2pkhUtxos = (await p2pkhInstance.getUtxos()).filter(isNonTokenUtxo).sort(utxoComparator).reverse();

      expect(() => {
        new TransactionBuilder({ provider })
          .addInput(p2pkhUtxos[0], p2pkhInstance.unlock.spend(carolPub, new SignatureTemplate(carolPriv)))
          .addOutput({ to: bobAddress.slice(0, -1), amount: 1000n })
          .build();
      }).toThrow('CashAddress decoding error');
    });

    it('should fail when trying to send tokens to non-token address', async () => {
      const tokenUtxo = (await p2pkhInstance.getUtxos()).find(isFungibleTokenUtxo)!;

      expect(() => {
        new TransactionBuilder({ provider })
          .addInput(tokenUtxo, p2pkhInstance.unlock.spend(carolPub, new SignatureTemplate(carolPriv)))
          .addOutput({ to: bobAddress, amount: 1000n, token: tokenUtxo.token })
          .build();
      }).toThrow('Tried to send tokens to an address without token support');
    });

    it('should fail when trying to send negative BCH amount or token amount', async () => {
      const tokenUtxo = (await p2pkhInstance.getUtxos()).find(isFungibleTokenUtxo)!;

      expect(() => {
        new TransactionBuilder({ provider })
          .addInput(tokenUtxo, p2pkhInstance.unlock.spend(carolPub, new SignatureTemplate(carolPriv)))
          .addOutput({ to: bobTokenAddress, amount: -1000n, token: tokenUtxo.token })
          .build();
      }).toThrow('Tried to add an output with -1000 satoshis, which is less than the required minimum for this output-type');

      expect(() => {
        new TransactionBuilder({ provider })
          .addInput(tokenUtxo, p2pkhInstance.unlock.spend(carolPub, new SignatureTemplate(carolPriv)))
          .addOutput({ to: bobTokenAddress, amount: 1000n, token: { amount: -1000n, category: tokenUtxo.token!.category } })
          .build();
      }).toThrow('Tried to add an output with -1000 tokens, which is invalid');
    });

    it('should fail when adding undefined input', async () => {
      const p2pkhUtxos = (await p2pkhInstance.getUtxos()).filter(isNonTokenUtxo).sort(utxoComparator).reverse();
      const undefinedUtxo = p2pkhUtxos[1000];

      expect(() => {
        new TransactionBuilder({ provider })
          .addInput(undefinedUtxo, p2pkhInstance.unlock.spend(carolPub, new SignatureTemplate(carolPriv)))
          .addOutput({ to: bobAddress, amount: 1000n })
          .build();
      }).toThrow('Input is undefined');
    });
  });

  describe('UTXO / unlocker mismatch checks', () => {
    it('should fail when spending a contract UTXO with an unlocker of a different contract', async () => {
      const p2pkhUtxos = (await p2pkhInstance.getUtxos()).filter(isNonTokenUtxo);

      expect(() =>
        new TransactionBuilder({ provider }).addInput(
          p2pkhUtxos[0],
          twtInstance.unlock.transfer(new SignatureTemplate(carolPriv)),
        ),
      ).toThrow(UnlockerLockingBytecodeMismatchError);
    });

    it('should fail when spending a contract UTXO with an unlocker of the same contract with a different address type', async () => {
      const p2sh20Instance = new Contract(p2pkhArtifact, [carolPkh], { provider, contractType: 'p2sh20' });
      const p2pkhUtxos = (await p2pkhInstance.getUtxos()).filter(isNonTokenUtxo);

      expect(() =>
        new TransactionBuilder({ provider }).addInput(
          p2pkhUtxos[0],
          p2sh20Instance.unlock.spend(carolPub, new SignatureTemplate(carolPriv)),
        ),
      ).toThrow(UnlockerLockingBytecodeMismatchError);
    });

    it('should fail when spending a P2PKH UTXO with a SignatureTemplate for a different key', async () => {
      const aliceUtxos = (await provider.getUtxos(aliceAddress)).filter(isNonTokenUtxo);

      expect(() =>
        new TransactionBuilder({ provider }).addInput(aliceUtxos[0], new SignatureTemplate(bobPriv).unlockP2PKH()),
      ).toThrow(UnlockerLockingBytecodeMismatchError);
    });

    it('should compare the UTXO and unlocker locking bytecode case-insensitively', async () => {
      const utxo = randomUtxo({ lockingBytecode: p2pkhInstance.lockingBytecode.toUpperCase() });
      const unlocker = p2pkhInstance.unlock.spend(carolPub, new SignatureTemplate(carolPriv));

      expect(() => new TransactionBuilder({ provider }).addInput(utxo, unlocker)).not.toThrow();
    });

    it('should fail when adding a UTXO without a lockingBytecode', async () => {
      const utxoWithoutLockingBytecode = randomUtxo() as SpendableUtxo;

      expect(() =>
        new TransactionBuilder({ provider }).addInput(
          utxoWithoutLockingBytecode,
          new SignatureTemplate(bobPriv).unlockP2PKH(),
        ),
      ).toThrow(InputMissingLockingBytecodeError);
    });
  });

  describe('test TransactionBuilder.generateWcTransactionObject', () => {
    it('should match the generateWcTransactionObjectFixture ', async () => {
      const p2pkhUtxos = (await p2pkhInstance.getUtxos()).filter(isNonTokenUtxo).sort(utxoComparator).reverse();
      const contractUtxo = p2pkhUtxos[0];
      const bobUtxos = await provider.getUtxos(bobAddress);

      const placeholderUnlocker = placeholderP2PKHUnlocker(bobAddress);
      const placeholderPubKey = placeholderPublicKey();
      const placeholderSig = placeholderSignature();

      // use the CashScript SDK to construct a transaction
      const transactionBuilder = new TransactionBuilder({ provider })
        .addInput(contractUtxo, p2pkhInstance.unlock.spend(placeholderPubKey, placeholderSig))
        .addInput(bobUtxos[0], placeholderUnlocker)
        .addOutput({ to: bobAddress, amount: 100_000n });

      // Generate WalletConnect transaction object with custom 'broadcast' and 'userPrompt' options
      const wcTransactionObj = transactionBuilder.generateWcTransactionObject({
        broadcast: true,
        userPrompt: 'Example Contract transaction',
      });

      const expectedResult = generateWcTransactionObjectFixture;
      expect(JSON.parse(stringify(wcTransactionObj))).toEqual(expectedResult);
    });
  });

  describe('test TransactionBuilder.getTransactionSize', () => {
    it('should size placeholder P2PKH inputs as signed inputs', async () => {
      const aliceUtxos = (await provider.getUtxos(aliceAddress)).filter(isNonTokenUtxo);

      const placeholderSize = new TransactionBuilder({ provider })
        .addInput(aliceUtxos[0], placeholderP2PKHUnlocker(aliceAddress))
        .addOutput({ to: aliceAddress, amount: 1000n })
        .getTransactionSize();

      const signedSize = new TransactionBuilder({ provider })
        .addInput(aliceUtxos[0], new SignatureTemplate(alicePriv).unlockP2PKH())
        .addOutput({ to: aliceAddress, amount: 1000n })
        .getTransactionSize();

      // the wallet signs with a 65-byte Schnorr signature, so the placeholder is sized exactly like the signed input
      expect(placeholderSize).toBe(signedSize);
    });

    it('should pay exactly the fee rate once a placeholder input is signed', async () => {
      const aliceUtxos = (await provider.getUtxos(aliceAddress)).filter(isNonTokenUtxo);

      const builder = new TransactionBuilder({ provider })
        .addInput(aliceUtxos[0], placeholderP2PKHUnlocker(aliceAddress))
        .addOutput({ to: aliceAddress, amount: 1000n })
        .addBchChangeOutputIfNeeded({ to: aliceAddress, feeRate: 1 });

      const signedSize = new TransactionBuilder({ provider })
        .addInput(aliceUtxos[0], new SignatureTemplate(alicePriv).unlockP2PKH())
        .addOutputs(builder.outputs)
        .getTransactionSize();

      expect(builder.calculateTransactionFee().feeSats).toBe(signedSize);
    });
  });

  it('should not fail when validly spending from only P2PKH inputs', async () => {
    const aliceUtxos = (await provider.getUtxos(aliceAddress)).filter(isNonTokenUtxo);
    const sigTemplate = new SignatureTemplate(alicePriv);

    expect(aliceUtxos.length).toBe(2);

    const change = aliceUtxos[0].satoshis + aliceUtxos[1].satoshis - 1000n;

    const transaction = new TransactionBuilder({ provider })
      .addInput(aliceUtxos[0], sigTemplate.unlockP2PKH())
      .addInput(aliceUtxos[1], sigTemplate.unlockP2PKH())
      .addOutput({ to: aliceAddress, amount: change });

    await expect(transaction.send()).resolves.not.toThrow();
  });

  it('should only accept unsigned 32-bit integer locktimes', () => {
    const transaction = new TransactionBuilder({ provider });

    expect(() => transaction.setLocktime(-1)).toThrow('Locktime -1 should be an integer between 0 and 4294967295');
    expect(() => transaction.setLocktime(2 ** 32)).toThrow('should be an integer between 0 and 4294967295');
    expect(() => transaction.setLocktime(1.5)).toThrow('should be an integer between 0 and 4294967295');
    expect(transaction.setLocktime(2 ** 32 - 1).locktime).toBe(2 ** 32 - 1);
  });

  describe('sequence numbers', () => {
    const mockProvider = new MockNetworkProvider();
    const unlocker = new SignatureTemplate(bobPriv).unlockP2PKH();
    const utxo = mockProvider.addUtxo(bobAddress, randomUtxo());

    const addInputWithSequence = (sequence?: number): TransactionBuilder =>
      new TransactionBuilder({ provider: mockProvider }).addInput(utxo, unlocker, { sequence });

    it('should accept valid relative timelocks and sequence numbers with the disable flag', () => {
      const validSequences = [0, 144, 0xffff, 0x400000, 0x40ffff, 0x80000000, 0x80010000, 0xfffffffe, 0xffffffff];
      for (const sequence of [undefined, ...validSequences]) {
        const transaction = addInputWithSequence(sequence).addOutput({ to: bobAddress, amount: 10_000n }).build();
        expect(decodeTransactionUnsafe(hexToBin(transaction)).inputs[0].sequenceNumber).toBe(sequence ?? 0xfffffffe);
      }
    });

    it('should only accept unsigned 32-bit integer sequence numbers', () => {
      expect(() => addInputWithSequence(-1)).toThrow('Sequence number -1 should be an integer between 0 and 4294967295');
      for (const sequence of [2 ** 32, 1.5, NaN, Infinity]) {
        expect(() => addInputWithSequence(sequence)).toThrow('should be an integer between 0 and 4294967295');
      }
    });

    it('should reject relative timelocks that set bits ignored by BIP68', () => {
      expect(() => addInputWithSequence(2592000)).toThrow(
        'Sequence number 2592000 enables a relative timelock but sets bits that BIP68 ignores',
      );
      for (const sequence of [0x10000, 0x200000, 0x410000, 0x800000, 0x40000000]) {
        expect(() => addInputWithSequence(sequence)).toThrow('sets bits that BIP68 ignores');
      }
    });

    it('should validate sequence numbers in addInputs', () => {
      const transaction = new TransactionBuilder({ provider: mockProvider });
      const options = { sequence: 2592000 };

      expect(() => transaction.addInputs([utxo], unlocker, options)).toThrow('sets bits that BIP68 ignores');
      expect(() => transaction.addInputs([{ ...utxo, unlocker, options }])).toThrow('sets bits that BIP68 ignores');
      expect(transaction.inputs).toHaveLength(0);

      transaction.addInputs([{ ...utxo, unlocker, options: { sequence: 144 } }]);
      expect(transaction.inputs[0].options?.sequence).toBe(144);
    });
  });

  it('should not report a failed transaction when the transaction cannot be retrieved after broadcasting', async () => {
    class LookupFailingMockNetworkProvider extends MockNetworkProvider {
      async getRawTransaction(): Promise<string> {
        throw new Error('not found');
      }
    }

    const lookupFailingProvider = new LookupFailingMockNetworkProvider();
    const contract = new Contract(p2pkhArtifact, [carolPkh], { provider: lookupFailingProvider });
    const utxo = lookupFailingProvider.addUtxo(contract.address, randomUtxo({ satoshis: 100_000n }));

    const transaction = new TransactionBuilder({ provider: lookupFailingProvider })
      .addInput(utxo, contract.unlock.spend(carolPub, new SignatureTemplate(carolPriv)))
      .addOutput({ to: carolAddress, amount: 1_000n });

    // Retrieving the transaction is retried for 10 minutes
    vi.useFakeTimers();
    const error = transaction.send().catch((e) => e);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    vi.useRealTimers();

    expect(await error).not.toBeInstanceOf(FailedTransactionError);
    expect((await error).message).toMatch(/^Transaction [0-9a-f]{64} was broadcast, but its details could not be retrieved/);
  });

  it('should preserve the Bitauth URI when broadcast fails', async () => {
    const failingProvider = new FailingMockNetworkProvider();
    const contract = new Contract(p2pkhArtifact, [carolPkh], { provider: failingProvider });
    const utxo = failingProvider.addUtxo(contract.address, randomUtxo({ satoshis: 100_000n }));

    const transaction = new TransactionBuilder({ provider: failingProvider })
      .addInput(utxo, contract.unlock.spend(carolPub, new SignatureTemplate(carolPriv)))
      .addOutput({ to: carolAddress, amount: 1_000n });

    await expect(transaction.send()).rejects.toMatchObject({
      reason: 'broadcast failed',
      bitauthUri: expect.stringMatching(/^https:\/\/ide\.bitauth\.com\/import-template\//),
    });
  });

  describe('change output management', () => {
    const carolUnlocker = (): ReturnType<typeof p2pkhInstance.unlock.spend> =>
      p2pkhInstance.unlock.spend(carolPub, new SignatureTemplate(carolPriv));

    const randomContractUtxo = (defaults?: Partial<Utxo>): SpendableUtxo =>
      randomUtxo({ ...defaults, lockingBytecode: p2pkhInstance.lockingBytecode });

    describe('BCH change lock', () => {
      it('should prevent further inputs or outputs after a BCH change output was added', () => {
        const builder = new TransactionBuilder({ provider })
          .addInput(randomContractUtxo(), carolUnlocker())
          .addOutput({ to: bobAddress, amount: 1000n })
          .addBchChangeOutputIfNeeded({ to: aliceAddress, feeRate: 1.0 });

        expect(() => builder.addInput(randomContractUtxo(), carolUnlocker())).toThrow(OutputBchChangeLockedError);
        expect(() => builder.addOutput({ to: bobAddress, amount: 1000n })).toThrow(OutputBchChangeLockedError);
        expect(() => builder.addOpReturnOutput(['hello'])).toThrow(OutputBchChangeLockedError);
      });

      it('should still lock when no change output was added because the surplus would be dust', () => {
        // Output leaves only a few satoshis of surplus, well below dust — no change output is added
        const builder = new TransactionBuilder({ provider })
          .addInput(randomContractUtxo({ satoshis: 2_000n }), carolUnlocker())
          .addOutput({ to: bobAddress, amount: 1_500n });
        const outputCountBefore = builder.outputs.length;
        builder.addBchChangeOutputIfNeeded({ to: aliceAddress, feeRate: 1.0 });

        expect(builder.outputs.length).toBe(outputCountBefore);
        expect(() => builder.addOpReturnOutput(['hello'])).toThrow(OutputBchChangeLockedError);
      });

      it('should throw InsufficientFundsError when inputs cannot cover outputs and fee', () => {
        const builder = new TransactionBuilder({ provider })
          .addInput(randomContractUtxo({ satoshis: 1_000n }), carolUnlocker())
          .addOutput({ to: bobAddress, amount: 1_000n });

        try {
          builder.addBchChangeOutputIfNeeded({ to: aliceAddress, feeRate: 1.0 });
          expect.unreachable();
        } catch (error) {
          expect(error).toBeInstanceOf(InsufficientFundsError);
          const insufficient = error as InsufficientFundsError;
          expect(insufficient.available).toBe(1_000n);
          expect(insufficient.shortfall).toBe(insufficient.required - 1_000n);
          expect(insufficient.shortfall).toBeGreaterThan(0n);
        }
      });
    });

    describe('addBchChangeOutputIfNeeded', () => {
      it('should never pay less than the fee rate with ECDSA signatures', () => {
        const ecdsaTemplate = new SignatureTemplate(carolPriv, SighashType.SIGHASH_ALL, SignatureAlgorithm.ECDSA);
        const carolLockingBytecode = binToHex(addressToLockScript(carolAddress));

        for (let i = 0; i < 100; i += 1) {
          const builder = new TransactionBuilder({ provider })
            .addInput(randomUtxo({ lockingBytecode: carolLockingBytecode }), ecdsaTemplate.unlockP2PKH())
            .addInput(randomContractUtxo(), p2pkhInstance.unlock.spend(carolPub, ecdsaTemplate))
            .addOutput({ to: bobAddress, amount: 10_000n })
            .addBchChangeOutputIfNeeded({ to: aliceAddress, feeRate: 1 });

          expect(() => builder.build()).not.toThrow();
        }
      });

      it('should account for the unlocking bytecode CompactSize boundary when an ECDSA signature grows from 252 to 253 bytes', () => {
        const artifact = compileString(
          'contract Pad(pubkey pk) { function spend(sig s, bytes pad) { require(checkSig(s, pk) && pad.length >= 0); } }',
        );
        const ecdsa = new SignatureTemplate(
          hexToBin('0000000000000000000000000000000000000000000000000000000000000001'),
          SighashType.SIGHASH_ALL,
          SignatureAlgorithm.ECDSA,
        );
        const padContract = new Contract(artifact, [ecdsa.publicKey], { provider });
        const utxo: SpendableUtxo = {
          txid: '00'.repeat(32),
          vout: 1,
          satoshis: 100_000n,
          lockingBytecode: padContract.lockingBytecode,
        };
        const unlocker = padContract.unlock.spend(ecdsa, new Uint8Array(136));

        const before = decodeTransactionUnsafe(
          hexToBin(
            new TransactionBuilder({ provider })
              .addInput(utxo, unlocker)
              .addOutput({ to: padContract.address, amount: 10_000n })
              .build(),
          ),
        );
        expect(before.inputs[0].unlockingBytecode.length).toBe(252);

        const afterHex = new TransactionBuilder({ provider })
          .addInput(utxo, unlocker)
          .addOutput({ to: padContract.address, amount: 10_000n })
          .addBchChangeOutputIfNeeded({ to: padContract.address, feeRate: 1 })
          .build();
        const after = decodeTransactionUnsafe(hexToBin(afterHex));
        expect(after.inputs[0].unlockingBytecode.length).toBe(253);
      });

      it('should account for the output count CompactSize boundary when adding the 253rd output', () => {
        const builder = new TransactionBuilder({ provider }).addInput(
          randomContractUtxo({ satoshis: 1_000_000n }),
          carolUnlocker(),
        );

        for (let i = 0; i < 252; i += 1) {
          builder.addOutput({ to: bobAddress, amount: 1_000n });
        }

        const txHex = builder.addBchChangeOutputIfNeeded({ to: aliceAddress, feeRate: 1 }).build();
        const tx = decodeTransactionUnsafe(hexToBin(txHex));
        expect(tx.outputs.length).toBe(253);
      });
    });

    describe('token change lock', () => {
      it('should prevent further inputs or outputs of the same category after a token change output was added', () => {
        const token = randomToken();
        const builder = new TransactionBuilder({ provider })
          .addInput(randomContractUtxo({ token }), carolUnlocker())
          .addTokenChangeOutputIfNeeded({ category: token.category, to: aliceTokenAddress });

        expect(() => builder.addInput(randomContractUtxo({ token }), carolUnlocker())).toThrow(OutputTokenChangeLockedError);
        expect(() =>
          builder.addOutput({
            to: bobTokenAddress,
            amount: 1000n,
            token: { amount: 100n, category: token.category },
          }),
        ).toThrow(OutputTokenChangeLockedError);
      });

      it('should leave other categories and non-token inputs/outputs unaffected', () => {
        const tokenA = randomToken();
        const tokenB = randomToken();
        const builder = new TransactionBuilder({ provider })
          .addInput(randomContractUtxo({ token: tokenA }), carolUnlocker())
          .addTokenChangeOutputIfNeeded({ category: tokenA.category, to: aliceTokenAddress });

        expect(() => {
          builder.addInput(randomContractUtxo({ token: tokenB }), carolUnlocker());
          builder.addOutput({ to: bobTokenAddress, amount: 1000n, token: { amount: 100n, category: tokenB.category } });
          builder.addInput(randomContractUtxo(), carolUnlocker());
          builder.addOutput({ to: bobAddress, amount: 1000n });
          builder.addOpReturnOutput(['hello']);
        }).not.toThrow();
      });
    });

    describe('addTokenChangeOutputIfNeeded', () => {
      it('should add a token change output for the surplus of a single fungible category', () => {
        const token = randomToken({ amount: 1000n });

        const tx = new TransactionBuilder({ provider })
          .addInput(randomContractUtxo({ token }), carolUnlocker())
          .addOutput({ to: bobTokenAddress, amount: 1000n, token: { amount: 400n, category: token.category } })
          .addTokenChangeOutputIfNeeded({ category: token.category, to: aliceTokenAddress })
          .build();

        const txOutputs = getTxOutputs(decodeTransactionUnsafe(hexToBin(tx)));
        const changeOutput = txOutputs.find((o) => o.to === aliceTokenAddress);
        expect(changeOutput).toBeDefined();
        expect(changeOutput!.token).toEqual({ amount: 600n, category: token.category });
        expect(changeOutput!.amount).toBeGreaterThan(0n);
      });

      it('should lock the category without adding an output when no change is needed', () => {
        const token = randomToken({ amount: 1000n });
        const builder = new TransactionBuilder({ provider })
          .addInput(randomContractUtxo({ token }), carolUnlocker())
          // Match input amount with an explicit output so there's no surplus
          .addOutput({ to: bobTokenAddress, amount: 1000n, token: { amount: 1000n, category: token.category } });

        const outputCountBefore = builder.outputs.length;
        builder.addTokenChangeOutputIfNeeded({ category: token.category, to: aliceTokenAddress });
        expect(builder.outputs.length).toBe(outputCountBefore);
        expect(() => builder.addInput(randomContractUtxo({ token }), carolUnlocker())).toThrow(OutputTokenChangeLockedError);
      });

      it('should scope the change output to the configured category across multiple invocations', () => {
        const tokenA = randomToken({ amount: 1000n });
        const tokenB = randomToken({ amount: 5000n });

        const tx = new TransactionBuilder({ provider })
          .addInput(randomContractUtxo({ token: tokenA }), carolUnlocker())
          .addInput(randomContractUtxo({ token: tokenB }), carolUnlocker())
          .addOutput({ to: bobTokenAddress, amount: 1000n, token: { amount: 700n, category: tokenA.category } })
          .addOutput({ to: bobTokenAddress, amount: 1000n, token: { amount: 2000n, category: tokenB.category } })
          .addTokenChangeOutputIfNeeded({ category: tokenA.category, to: aliceTokenAddress })
          .addTokenChangeOutputIfNeeded({ category: tokenB.category, to: carolTokenAddress })
          .build();

        const txOutputs = getTxOutputs(decodeTransactionUnsafe(hexToBin(tx)));
        const aliceChange = txOutputs.find((o) => o.to === aliceTokenAddress);
        const carolChange = txOutputs.find((o) => o.to === carolTokenAddress);
        expect(aliceChange!.token).toEqual({ amount: 300n, category: tokenA.category });
        expect(carolChange!.token).toEqual({ amount: 3000n, category: tokenB.category });
      });

      it('should compare token categories case-insensitively', () => {
        const token = randomToken({ amount: 1000n });
        const upperCaseCategory = token.category.toUpperCase();

        const builder = new TransactionBuilder({ provider, allowImplicitFungibleTokenBurn: true })
          .addInput(randomContractUtxo({ token }), carolUnlocker())
          .addOutput({ to: bobTokenAddress, amount: 1000n, token: { amount: 400n, category: upperCaseCategory } })
          .addTokenChangeOutputIfNeeded({ category: upperCaseCategory, to: aliceTokenAddress });

        const txOutputs = getTxOutputs(decodeTransactionUnsafe(hexToBin(builder.build())));
        const changeOutput = txOutputs.find((o) => o.to === aliceTokenAddress);
        expect(changeOutput!.token).toEqual({ amount: 600n, category: token.category });

        expect(() => builder.addInput(randomContractUtxo({ token }), carolUnlocker())).toThrow(OutputTokenChangeLockedError);

        expect(() =>
          new TransactionBuilder({ provider })
            .addInput(randomContractUtxo({ token }), carolUnlocker())
            .addOutput({ to: bobTokenAddress, amount: 1000n, token: { amount: 1000n, category: upperCaseCategory } })
            .build(),
        ).not.toThrow();
      });

      it('should fail when the change address does not support tokens', () => {
        const token = randomToken();
        const builder = new TransactionBuilder({ provider }).addInput(randomContractUtxo({ token }), carolUnlocker());

        expect(() => {
          builder.addTokenChangeOutputIfNeeded({ category: token.category, to: aliceAddress });
        }).toThrow(TokensToNonTokenAddressError);
      });

      it('should fail when a BCH change output was already added', () => {
        const token = randomToken();
        const builder = new TransactionBuilder({ provider })
          .addInput(randomContractUtxo({ token }), carolUnlocker())
          .addBchChangeOutputIfNeeded({ to: aliceAddress, feeRate: 1.0 });

        expect(() => {
          builder.addTokenChangeOutputIfNeeded({ category: token.category, to: aliceTokenAddress });
        }).toThrow(OutputBchChangeLockedError);
      });
    });
  });
});
