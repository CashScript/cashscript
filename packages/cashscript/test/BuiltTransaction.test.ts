import { binToHex, stringify } from '@bitauth/libauth';
import {
  BuiltTransaction,
  Contract,
  MockNetworkProvider,
  PlaceholderUnlockerError,
  SignatureAlgorithm,
  SignatureTemplate,
  TransactionBuilder,
  getOutputsAsUtxos,
  placeholderP2PKHUnlocker,
  placeholderPublicKey,
  placeholderSignature,
  randomToken,
  randomUtxo,
  toTxid,
} from '../src/index.js';
import '../src/test/VitestExtensions.js';
import { addressToLockScript } from '../src/utils.js';
import p2pkhArtifact from './fixture/p2pkh.artifact.js';
import { aliceAddress, alicePkh, alicePriv, alicePub, aliceTokenAddress, bobAddress, bobPriv } from './fixture/vars.js';

describe('BuiltTransaction', () => {
  it('exposes consistent hex, txid, size, fee, locktime, inputs, outputs, and outputsAsUtxos', () => {
    const provider = new MockNetworkProvider();
    const contract = new Contract(p2pkhArtifact, [alicePkh], { provider });
    const token = randomToken({ amount: 500n });
    const utxo = provider.addUtxo(contract.address, randomUtxo({ satoshis: 20_000n, token }));

    const tx = new TransactionBuilder({ provider })
      .addInput(utxo, contract.unlock.spend(alicePub, new SignatureTemplate(alicePriv)))
      .addOpReturnOutput(['hello'])
      .addOutput({ to: aliceTokenAddress, amount: 15_000n, token })
      .addOutput({ to: bobAddress, amount: 3_000n })
      .setLocktime(100_000)
      .build();

    expect(tx).toBeInstanceOf(BuiltTransaction);
    expect(tx.txid).toBe(toTxid(tx.hex));
    expect(tx.size).toBe(tx.hex.length / 2);
    expect(tx.fee).toBe(2_000n);
    expect(tx.locktime).toBe(100_000);
    expect(tx.inputs).toHaveLength(1);
    expect(tx.inputs[0]).toMatchObject({ txid: utxo.txid, vout: utxo.vout, satoshis: 20_000n });
    expect(tx.outputs).toHaveLength(3);
    expect(tx.outputs[1]).toEqual({ to: aliceTokenAddress, amount: 15_000n, token });
    expect(tx.outputs[2]).toEqual({ to: bobAddress, amount: 3_000n });

    // outputsAsUtxos excludes OP_RETURN at index 0 while preserving vout indices 1 and 2
    expect(tx.outputsAsUtxos).toEqual(getOutputsAsUtxos(tx.hex));
    expect(tx.outputsAsUtxos).toHaveLength(2);
    expect(tx.outputsAsUtxos[0]).toMatchObject({ txid: tx.txid, vout: 1, satoshis: 15_000n, token });
    expect(tx.outputsAsUtxos[1]).toMatchObject({ txid: tx.txid, vout: 2, satoshis: 3_000n });
  });

  it('signs only once even when inspecting, debugging, exporting templates, and sending', async () => {
    const provider = new MockNetworkProvider();
    const contract = new Contract(p2pkhArtifact, [alicePkh], { provider });
    const contractUtxo = provider.addUtxo(contract.address, randomUtxo({ satoshis: 20_000n }));
    const p2pkhUtxo = provider.addUtxo(aliceAddress, randomUtxo({ satoshis: 20_000n }));

    const template = new SignatureTemplate(alicePriv);
    const signSpy = vi.spyOn(template, 'generateSignature');

    const tx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.spend(alicePub, template))
      .addInput(p2pkhUtxo, template.unlockP2PKH())
      .addOutput({ to: bobAddress, amount: 38_000n })
      .build();

    // Signed once per input during build()
    expect(signSpy).toHaveBeenCalledTimes(2);

    tx.debug();
    tx.getVmResourceUsage();
    tx.getBitauthUri();
    tx.getLibauthTemplate();
    const sent = await tx.send();

    expect(sent).toBe(tx);
    expect(signSpy).toHaveBeenCalledTimes(2);
  });

  it('snapshots builder state so mutating the builder afterwards does not affect built transactions', () => {
    const provider = new MockNetworkProvider();
    const utxo = provider.addUtxo(aliceAddress, randomUtxo({ satoshis: 30_000n }));
    const unlocker = new SignatureTemplate(alicePriv).unlockP2PKH();
    const lockScript = addressToLockScript(bobAddress);

    const builder = new TransactionBuilder({ provider })
      .addInput(utxo, unlocker)
      .addOutput({ to: lockScript, amount: 10_000n })
      .setLocktime(10);

    const tx1 = builder.build();
    const tx1HexBefore = tx1.hex;
    const tx1TxidBefore = tx1.txid;

    // Mutate the caller-owned Uint8Array and continue mutating the builder
    lockScript.fill(0);
    builder.addOutput({ to: aliceAddress, amount: 10_000n }).setLocktime(20);
    const tx2 = builder.build();

    expect(tx1.hex).toBe(tx1HexBefore);
    expect(tx1.txid).toBe(tx1TxidBefore);
    expect(tx1.locktime).toBe(10);
    expect(tx1.outputs).toHaveLength(1);
    expect(tx1.fee).toBe(20_000n);

    expect(tx2.txid).not.toBe(tx1.txid);
    expect(tx2.locktime).toBe(20);
    expect(tx2.outputs).toHaveLength(2);
    expect(tx2.fee).toBe(10_000n);

    // Mutating returned outputsAsUtxos does not corrupt tx1
    const utxos = tx1.outputsAsUtxos;
    utxos.pop();
    expect(tx1.outputsAsUtxos).toHaveLength(1);

    // Snapshotted arrays and entries are frozen
    expect(Object.isFrozen(tx1.inputs)).toBe(true);
    expect(Object.isFrozen(tx1.outputs)).toBe(true);
    expect(Object.isFrozen(tx1.inputs[0])).toBe(true);
    expect(Object.isFrozen(tx1.outputs[0])).toBe(true);
  });

  it('is not affected by changes to the results of debug()', () => {
    const provider = new MockNetworkProvider();
    const contract = new Contract(p2pkhArtifact, [alicePkh], { provider });
    const contractUtxo = provider.addUtxo(contract.address, randomUtxo({ satoshis: 20_000n, token: randomToken() }));

    const tx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.spend(alicePub, new SignatureTemplate(alicePriv)))
      .addOutput({ to: aliceTokenAddress, amount: 18_000n, token: contractUtxo.token })
      .build();
    const { outputsAsUtxos } = tx;

    const { transaction, sourceOutputs } = tx.debug()[0][0].program;
    transaction.outputs[0].valueSatoshis = 1n;
    transaction.outputs[0].lockingBytecode.fill(0);
    transaction.inputs[0].unlockingBytecode.fill(0);
    sourceOutputs[0].valueSatoshis = 1n;
    sourceOutputs[0].token!.amount = 1n;

    expect(tx).not.toFailRequire();
    expect(tx.outputsAsUtxos).toEqual(outputsAsUtxos);
  });

  it('supports chaining transactions before broadcasting either', async () => {
    const provider = new MockNetworkProvider();
    const initialUtxo = provider.addUtxo(aliceAddress, randomUtxo({ satoshis: 20_000n }));
    const aliceUnlocker = new SignatureTemplate(alicePriv).unlockP2PKH();

    const tx1 = new TransactionBuilder({ provider })
      .addInput(initialUtxo, aliceUnlocker)
      .addOpReturnOutput(['chain-1'])
      .addOutput({ to: aliceAddress, amount: 15_000n })
      .build();

    const [nextUtxo] = tx1.outputsAsUtxos;
    expect(nextUtxo.vout).toBe(1);

    const tx2 = new TransactionBuilder({ provider })
      .addInput(nextUtxo, aliceUnlocker)
      .addOutput({ to: bobAddress, amount: 12_000n })
      .build();

    await tx1.send();
    await tx2.send();

    const bobUtxos = await provider.getUtxos(bobAddress);
    expect(bobUtxos).toEqual([expect.objectContaining({ txid: tx2.txid, vout: 0, satoshis: 12_000n })]);
  });

  it('rejects placeholder unlockers in build() with the failing input index', () => {
    const provider = new MockNetworkProvider();
    const utxo1 = provider.addUtxo(aliceAddress, randomUtxo({ satoshis: 10_000n }));
    const utxo2 = provider.addUtxo(bobAddress, randomUtxo({ satoshis: 10_000n }));

    const builder = new TransactionBuilder({ provider })
      .addInput(utxo1, new SignatureTemplate(alicePriv).unlockP2PKH())
      .addInput(utxo2, placeholderP2PKHUnlocker(bobAddress))
      .addOutput({ to: aliceAddress, amount: 18_000n });

    try {
      builder.build();
      expect.unreachable('Expected build() to throw PlaceholderUnlockerError');
    } catch (error) {
      expect(error).toBeInstanceOf(PlaceholderUnlockerError);
      expect((error as PlaceholderUnlockerError).inputIndex).toBe(1);
    }

    // WalletConnect draft generation still succeeds on the same builder
    expect(() => builder.generateWcTransactionObject()).not.toThrow();
  });

  const ecdsaTemplate = new SignatureTemplate(alicePriv, undefined, SignatureAlgorithm.ECDSA);

  it.each([
    { name: 'bytes', signature: placeholderSignature() },
    { name: 'hex', signature: binToHex(placeholderSignature()) },
    { name: 'ECDSA', signature: ecdsaTemplate.generatePlaceholderSignature() },
  ])('rejects a placeholder signature argument in build() ($name)', ({ signature }) => {
    const provider = new MockNetworkProvider();
    const contract = new Contract(p2pkhArtifact, [alicePkh], { provider });
    const contractUtxo = provider.addUtxo(contract.address, randomUtxo({ satoshis: 20_000n }));

    const builder = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.spend(placeholderPublicKey(), signature))
      .addOutput({ to: aliceAddress, amount: 18_000n });

    expect(() => builder.build()).toThrow(new PlaceholderUnlockerError(0));

    // Drafts with placeholder signatures can still be sized and sent to a wallet
    expect(builder.getTransactionSize()).toBeGreaterThan(0);
    expect(() => builder.generateWcTransactionObject()).not.toThrow();
  });

  it('does not broadcast when local debug() evaluation fails in send()', async () => {
    const provider = new MockNetworkProvider();
    const sendSpy = vi.spyOn(provider, 'sendRawTransaction');
    const contract = new Contract(p2pkhArtifact, [alicePkh], { provider });
    const utxo = provider.addUtxo(contract.address, randomUtxo({ satoshis: 10_000n }));

    const failingTx = new TransactionBuilder({ provider })
      .addInput(utxo, contract.unlock.spend(alicePub, new SignatureTemplate(bobPriv)))
      .addOutput({ to: aliceAddress, amount: 8_000n })
      .build();

    await expect(failingTx.send()).rejects.toThrow('require(checkSig(s, pk))');
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('throws a clear TypeError when a TransactionBuilder is passed directly to test matchers', () => {
    const provider = new MockNetworkProvider();
    const contract = new Contract(p2pkhArtifact, [alicePkh], { provider });
    const utxo = provider.addUtxo(contract.address, randomUtxo({ satoshis: 10_000n }));

    const builder = new TransactionBuilder({ provider })
      .addInput(utxo, contract.unlock.spend(alicePub, new SignatureTemplate(alicePriv)))
      .addOutput({ to: aliceAddress, amount: 8_000n });

    expect(() => expect(builder).toFailRequire()).toThrow(TypeError);
    expect(() => expect(builder).toFailRequire()).toThrow('Call .build()');
    expect(() => expect(builder).not.toFailRequire()).toThrow(TypeError);
    expect(() => expect(builder).toFailRequireWith('anything')).toThrow(TypeError);
    expect(() => expect(builder).toLog()).toThrow(TypeError);
  });

  it('serializes cleanly via JSON.stringify() and libauth stringify() without leaking private keys or provider state', () => {
    const provider = new MockNetworkProvider();
    const contract = new Contract(p2pkhArtifact, [alicePkh], { provider });
    const token = randomToken({ amount: 500n });
    const utxo = provider.addUtxo(contract.address, randomUtxo({ satoshis: 10_000n, token }));

    const tx = new TransactionBuilder({ provider })
      .addInput(utxo, contract.unlock.spend(alicePub, new SignatureTemplate(alicePriv)))
      .addOpReturnOutput(['memo'])
      .addOutput({ to: aliceTokenAddress, amount: 8_000n, token })
      .build();

    const json = JSON.stringify(tx);
    const parsed = JSON.parse(json);
    expect(parsed).toMatchObject({
      txid: tx.txid,
      hex: tx.hex,
      size: tx.size,
      fee: '2000',
      locktime: 0,
      inputs: [{ txid: utxo.txid, vout: utxo.vout, satoshis: '10000', token: { category: token.category, amount: '500' } }],
      outputs: [
        { to: expect.stringMatching(/^6a/), amount: '0' },
        { to: aliceTokenAddress, amount: '8000', token: { category: token.category, amount: '500' } },
      ],
    });
    expect(json).not.toContain(binToHex(alicePriv));
    expect(json).not.toContain('unlocker');
    expect(json).not.toContain('provider');

    // Libauth stringify() also works seamlessly
    expect(JSON.parse(stringify(tx))).toEqual(parsed);
  });
});
