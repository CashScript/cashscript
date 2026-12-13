import { binToHex } from '@bitauth/libauth';
import {
  Contract,
  FailedRequireError,
  MockNetworkProvider,
  SignatureTemplate,
  TransactionBuilder,
  randomUtxo,
} from '../../src/index.js';
import { fixtures } from '../fixture/libauth-template/fixtures.js';
import Mecenas from '../fixture/mecenas.artifact.js';
import P2PKH from '../fixture/p2pkh.artifact.js';
import { aliceAddress, alicePkh, alicePriv, alicePub, bobPkh, bobPriv } from '../fixture/vars.js';
import { expectNoPrivateKeysInTemplate, expectSameDebugOutcomeAsTemplate } from '../test-util.js';

describe('Libauth Template generation tests (single-contract)', () => {
  it.each(fixtures)('should generate a valid libauth template with private keys for $name', (fixture) => {
    const generatedTemplate = fixture.transaction.getLibauthTemplate({ includePrivateKeys: true });
    // console.warn(JSON.stringify(generatedTemplate, null, 2));
    // console.warn(fixture.transaction.getBitauthUri({ includePrivateKeys: true }));
    expect(generatedTemplate).toEqual(fixture.template);
  });

  it.each(fixtures)('should omit private keys from libauth template by default for $name', (fixture) => {
    expectNoPrivateKeysInTemplate(fixture.transaction.getLibauthTemplate());
  });

  it.each(fixtures)('should match template debug outcome when debugging directly for $name', (fixture) => {
    expectSameDebugOutcomeAsTemplate(fixture.transaction);
  });
});

describe('Private key configuration in Bitauth templates and URIs', () => {
  const provider = new MockNetworkProvider();
  const p2pkhContract = new Contract(P2PKH, [alicePkh], { provider });
  const p2pkhUtxo = provider.addUtxo(p2pkhContract.address, randomUtxo({ satoshis: 10_000n }));
  const mecenasContract = new Contract(Mecenas, [alicePkh, bobPkh, 10_000n], { provider });
  const mecenasUtxo = provider.addUtxo(mecenasContract.address, randomUtxo({ satoshis: 50_000n }));

  const buildP2pkhTx = (includePrivateKeysInBitauthUri?: boolean, signerPriv = alicePriv): TransactionBuilder =>
    new TransactionBuilder({ provider, includePrivateKeysInBitauthUri })
      .addInput(p2pkhUtxo, p2pkhContract.unlock.spend(alicePub, new SignatureTemplate(signerPriv)))
      .addOutput({ to: aliceAddress, amount: 9_000n });

  const buildMecenasTx = (includePrivateKeysInBitauthUri: boolean, pledgeAmount = 10_000n): TransactionBuilder =>
    new TransactionBuilder({ provider, includePrivateKeysInBitauthUri })
      .addInput(mecenasUtxo, mecenasContract.unlock.receive())
      .addOutput({ to: aliceAddress, amount: pledgeAmount })
      .addOutput({ to: mecenasContract.address, amount: 39_000n });

  const getFailedRequireMessage = (tx: TransactionBuilder): string => {
    try {
      tx.debug();
    } catch (error) {
      expect(error).toBeInstanceOf(FailedRequireError);
      return (error as FailedRequireError).message;
    }
    throw new Error('Expected debug() to fail');
  };

  it('should respect TransactionBuilder includePrivateKeysInBitauthUri and per-call overrides', () => {
    const defaultTx = buildP2pkhTx();
    const optInTx = buildP2pkhTx(true);
    const alicePrivHex = binToHex(alicePriv);

    expectNoPrivateKeysInTemplate(defaultTx.getLibauthTemplate());
    expect(JSON.stringify(defaultTx.getLibauthTemplate({ includePrivateKeys: true }))).toContain(alicePrivHex);
    expect(JSON.stringify(optInTx.getLibauthTemplate())).toContain(alicePrivHex);
    expectNoPrivateKeysInTemplate(optInTx.getLibauthTemplate({ includePrivateKeys: false }));

    expect(defaultTx.getBitauthUri()).toBe(optInTx.getBitauthUri({ includePrivateKeys: false }));
    expect(defaultTx.getBitauthUri({ includePrivateKeys: true })).toBe(optInTx.getBitauthUri());
  });

  it('should only warn in getBitauthUri when private keys are actually embedded', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      buildP2pkhTx().getBitauthUri();
      buildP2pkhTx(true).getBitauthUri({ includePrivateKeys: false });
      buildMecenasTx(true).getBitauthUri();
      expect(warnSpy).not.toHaveBeenCalled();

      buildP2pkhTx().getBitauthUri({ includePrivateKeys: true });
      buildP2pkhTx(true).getBitauthUri();
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('WARNING: it is unsafe'));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('should only include the private key warning in debug errors when keys are embedded', () => {
    expect(getFailedRequireMessage(buildP2pkhTx(false, bobPriv))).not.toContain('WARNING: it is unsafe');
    expect(getFailedRequireMessage(buildP2pkhTx(true, bobPriv))).toContain('WARNING: it is unsafe');
    expect(getFailedRequireMessage(buildMecenasTx(true, 5_000n))).not.toContain('WARNING: it is unsafe');
  });
});
