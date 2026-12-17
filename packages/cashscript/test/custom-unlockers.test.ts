import { binToHex } from '@bitauth/libauth';
import { hash256, Op, scriptToBytecode } from '@cashscript/utils';
import {
  InvalidUnlockingBytecodeError,
  MockNetworkProvider,
  SignatureAlgorithm,
  SignatureTemplate,
  TransactionBuilder,
  type GenerateUnlockingBytecodeOptions,
  type SpendableUtxo,
  type Unlocker,
} from '../src/index.js';
import { createSighashPreimage, randomUtxo } from '../src/utils.js';
import { aliceAddress, alicePriv, alicePub } from './fixture/vars.js';

// Hand-written pay-to-public-key locking script without an artifact
const p2pkLockingBytecode = scriptToBytecode([alicePub, Op.OP_CHECKSIG]);

const createP2pkUnlocker = (template: SignatureTemplate): Unlocker => ({
  generateUnlockingBytecode: ({
    transaction,
    sourceOutputs,
    inputIndex,
    usePlaceholderSignatures,
  }: GenerateUnlockingBytecodeOptions): Uint8Array => {
    if (usePlaceholderSignatures) return scriptToBytecode([template.generatePlaceholderSignature()]);

    const preimage = createSighashPreimage(
      transaction,
      sourceOutputs,
      inputIndex,
      p2pkLockingBytecode,
      template.sighashType,
    );
    return scriptToBytecode([template.generateSignature(hash256(preimage))]);
  },
});

describe('Custom unlockers', () => {
  const provider = new MockNetworkProvider();
  const addP2pkUtxo = (): SpendableUtxo =>
    provider.addUtxo(binToHex(p2pkLockingBytecode), randomUtxo({ satoshis: 100_000n }));

  it('should send a transaction that spends an input with a signing custom unlocker', async () => {
    const transaction = new TransactionBuilder({ provider })
      .addInput(addP2pkUtxo(), createP2pkUnlocker(new SignatureTemplate(alicePriv)))
      .addOutput({ to: aliceAddress, amount: 50_000n })
      .addBchChangeOutputIfNeeded({ to: aliceAddress, feeRate: 1 });

    await expect(transaction.build().send()).resolves.toBeDefined();
    expect(transaction.calculateTransactionFee().feeSatsPerByte).toBe(1);
  });

  it('should size the fee for variable-length signatures when the unlocker supports usePlaceholderSignatures', () => {
    const ecdsaTemplate = new SignatureTemplate(alicePriv, undefined, SignatureAlgorithm.ECDSA);

    // ECDSA signatures vary in length, so we repeat the build
    for (let i = 0; i < 20; i += 1) {
      const transaction = new TransactionBuilder({ provider })
        .addInputs([addP2pkUtxo(), addP2pkUtxo(), addP2pkUtxo()], createP2pkUnlocker(ecdsaTemplate))
        .addOutput({ to: aliceAddress, amount: 50_000n + BigInt(i) })
        .addBchChangeOutputIfNeeded({ to: aliceAddress, feeRate: 1 });

      expect(() => transaction.build().debug()).not.toThrow();
    }
  });

  it('should name the failing input when a custom unlocker produces invalid unlocking bytecode', () => {
    const invalidUnlocker = { generateUnlockingBytecode: (): Uint8Array => scriptToBytecode([new Uint8Array(65).fill(1)]) };

    const transaction = new TransactionBuilder({ provider })
      .addInput(addP2pkUtxo(), createP2pkUnlocker(new SignatureTemplate(alicePriv)))
      .addInput(addP2pkUtxo(), invalidUnlocker)
      .addOutput({ to: aliceAddress, amount: 150_000n })
      .build();

    expect(() => transaction.debug()).toThrow(/^Error in transaction at input 1\.\nReason: .*signature/);
    expect(() => transaction.debug()).toThrow(expect.objectContaining({ inputIndex: 1 }));
    expect(() => transaction.debug()).toThrow('Bitauth URI: not available for transactions that contain custom unlockers');
  });

  it('should throw a descriptive error when generating a Bitauth template', () => {
    const transaction = new TransactionBuilder({ provider })
      .addInput(addP2pkUtxo(), createP2pkUnlocker(new SignatureTemplate(alicePriv)))
      .addOutput({ to: aliceAddress, amount: 50_000n })
      .build();

    const expectedError = 'Cannot generate a Bitauth template for a transaction that contains custom unlockers';
    expect(() => transaction.getBitauthUri()).toThrow(expectedError);
    expect(() => transaction.getLibauthTemplate()).toThrow(expectedError);
  });

  it('should throw when a custom unlocker does not return a Uint8Array', () => {
    const hexUnlocker = { generateUnlockingBytecode: () => '51' } as unknown as Unlocker;

    const transaction = new TransactionBuilder({ provider })
      .addInput(addP2pkUtxo(), hexUnlocker)
      .addOutput({ to: aliceAddress, amount: 50_000n });

    expect(() => transaction.build()).toThrow(InvalidUnlockingBytecodeError);
  });
});
