import { binToHex } from '@bitauth/libauth';
import {
  BuiltTransaction,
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
    const generatedTemplate = fixture.transaction.build().getLibauthTemplate({ includePrivateKeys: true });
    // console.warn(JSON.stringify(generatedTemplate, null, 2));
    // console.warn(fixture.transaction.build().getBitauthUri({ includePrivateKeys: true }));
    expect(generatedTemplate).toEqual(fixture.template);
  });

  it.each(fixtures)('should omit private keys from libauth template by default for $name', (fixture) => {
    expectNoPrivateKeysInTemplate(fixture.transaction.build().getLibauthTemplate());
  });

  it.each(fixtures)('should match template debug outcome when debugging directly for $name', (fixture) => {
    expectSameDebugOutcomeAsTemplate(fixture.transaction.build());
  });
});

describe('Private key configuration in Bitauth templates and URIs', () => {
  const provider = new MockNetworkProvider();
  const p2pkhContract = new Contract(P2PKH, [alicePkh], { provider });
  const p2pkhUtxo = provider.addUtxo(p2pkhContract.address, randomUtxo({ satoshis: 10_000n }));
  const mecenasContract = new Contract(Mecenas, [alicePkh, bobPkh, 10_000n], { provider });
  const mecenasUtxo = provider.addUtxo(mecenasContract.address, randomUtxo({ satoshis: 50_000n }));

  const buildP2pkhTx = (signerPriv = alicePriv): BuiltTransaction =>
    new TransactionBuilder({ provider })
      .addInput(p2pkhUtxo, p2pkhContract.unlock.spend(alicePub, new SignatureTemplate(signerPriv)))
      .addOutput({ to: aliceAddress, amount: 9_000n })
      .build();

  const buildMecenasTx = (): BuiltTransaction =>
    new TransactionBuilder({ provider })
      .addInput(mecenasUtxo, mecenasContract.unlock.receive())
      .addOutput({ to: aliceAddress, amount: 10_000n })
      .addOutput({ to: mecenasContract.address, amount: 39_000n })
      .build();

  it('should omit private keys by default and include them when includePrivateKeys is true', () => {
    const tx = buildP2pkhTx();
    const alicePrivHex = binToHex(alicePriv);

    expectNoPrivateKeysInTemplate(tx.getLibauthTemplate());
    expectNoPrivateKeysInTemplate(tx.getLibauthTemplate({ includePrivateKeys: false }));
    expect(JSON.stringify(tx.getLibauthTemplate({ includePrivateKeys: true }))).toContain(alicePrivHex);
    expect(tx.getBitauthUri()).toBe(tx.getBitauthUri({ includePrivateKeys: false }));
    expect(tx.getBitauthUri({ includePrivateKeys: true })).not.toBe(tx.getBitauthUri());
  });

  it('should only warn in getBitauthUri when private keys are actually embedded', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      buildP2pkhTx().getBitauthUri();
      buildP2pkhTx().getBitauthUri({ includePrivateKeys: false });
      buildMecenasTx().getBitauthUri({ includePrivateKeys: true });
      expect(warnSpy).not.toHaveBeenCalled();

      buildP2pkhTx().getBitauthUri({ includePrivateKeys: true });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('WARNING: it is unsafe'));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('should omit private keys and the unsafe warning from debug error URIs', () => {
    const failingTx = buildP2pkhTx(bobPriv);
    try {
      failingTx.debug();
      expect.unreachable('Expected debug() to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(FailedRequireError);
      const failedRequireError = error as FailedRequireError;
      expect(failedRequireError.message).not.toContain('WARNING: it is unsafe');
      expect(failedRequireError.bitauthUri).toBe(failingTx.getBitauthUri());
    }
  });
});
