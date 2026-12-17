import { binToHex, hexToBin } from '@bitauth/libauth';
import { asmToBytecode, asmToScript, bytecodeToAsm, placeholder } from '@cashscript/utils';
import {
  InsufficientFundsError,
  MockNetworkProvider,
  SignatureTemplate,
  TransactionBuilder,
  calculateDust,
  gatherBchUtxos,
  gatherFungibleTokenUtxos,
  getOutputsAsUtxos,
  randomToken,
  randomUtxo,
  toTxid,
} from '../src/index.js';
import { scriptToAddress, createUnlockingBytecode, getInputSize, isVersionAtLeast } from '../src/utils.js';
import { Network } from '../src/interfaces.js';
import { aliceAddress, alicePkh, alicePriv, alicePub, aliceTokenAddress } from './fixture/vars.js';

describe('utils', () => {
  describe('getInputSize', () => {
    it('should calculate input size for small script', () => {
      const inputScript = new Uint8Array(100).fill(0);

      const size = getInputSize(inputScript);

      const expectedSize = 100 + 40 + 1;
      expect(size).toEqual(expectedSize);
    });

    it('should calculate input size for large script', () => {
      const inputScript = new Uint8Array(255).fill(0);

      const size = getInputSize(inputScript);

      const expectedSize = 255 + 40 + 3;
      expect(size).toEqual(expectedSize);
    });
  });

  describe('createUnlockingBytecode', () => {
    it('should create an input script without selector', () => {
      const asm = `${binToHex(alicePkh)} OP_OVER OP_HASH160 OP_EQUALVERIFY OP_CHECKSIG`;
      const contractBytecode = asmToBytecode(asm);
      const args = [alicePub, placeholder(1)];

      const inputScript = createUnlockingBytecode('p2sh32', contractBytecode, args);

      const expectedInputScriptAsm = `00 ${binToHex(alicePub)} ${binToHex(asmToBytecode(asm))}`;
      expect(bytecodeToAsm(inputScript)).toEqual(expectedInputScriptAsm);
    });

    it('should create an input script with selector', () => {
      const asm = `${binToHex(alicePkh)} OP_OVER OP_HASH160 OP_EQUALVERIFY OP_CHECKSIG`;
      const contractBytecode = asmToBytecode(asm);
      const args = [alicePub, placeholder(1)];
      const selector = 1;

      const inputScript = createUnlockingBytecode('p2sh32', contractBytecode, args, selector);

      const expectedInputScriptAsm = `00 ${binToHex(alicePub)} OP_1 ${binToHex(asmToBytecode(asm))}`;
      expect(bytecodeToAsm(inputScript)).toEqual(expectedInputScriptAsm);
    });

    it('should create an input script for a P2S contract', () => {
      const asm = `${binToHex(alicePkh)} OP_OVER OP_HASH160 OP_EQUALVERIFY OP_CHECKSIG`;
      const contractBytecode = asmToBytecode(asm);
      const args = [alicePub, placeholder(1)];

      const inputScript = createUnlockingBytecode('p2s', contractBytecode, args);

      const expectedInputScriptAsm = `00 ${binToHex(alicePub)}`;
      expect(bytecodeToAsm(inputScript)).toEqual(expectedInputScriptAsm);
    });
  });

  describe('scriptToAddress', () => {
    it('should convert a redeem script to a cashaddress', () => {
      const asm = `${binToHex(alicePkh)} OP_OVER OP_HASH160 OP_EQUALVERIFY OP_CHECKSIG`;
      const contractBytecodeScript = asmToScript(asm);

      const mainnetAddressP2sh32 = scriptToAddress(contractBytecodeScript, Network.MAINNET, 'p2sh32', false);
      const testnetAddressP2sh32 = scriptToAddress(contractBytecodeScript, Network.TESTNET4, 'p2sh32', false);
      const regtestAddressP2sh32 = scriptToAddress(contractBytecodeScript, Network.REGTEST, 'p2sh32', false);
      const mainnetAddressP2sh20 = scriptToAddress(contractBytecodeScript, Network.MAINNET, 'p2sh20', false);
      const testnetAddressP2sh20 = scriptToAddress(contractBytecodeScript, Network.TESTNET4, 'p2sh20', false);
      const regtestAddressP2sh20 = scriptToAddress(contractBytecodeScript, Network.REGTEST, 'p2sh20', false);
      const mainnetAddressP2sh32Tokens = scriptToAddress(contractBytecodeScript, Network.MAINNET, 'p2sh32', true);
      const testnetAddressP2sh32Tokens = scriptToAddress(contractBytecodeScript, Network.TESTNET4, 'p2sh32', true);
      const regtestAddressP2sh32Tokens = scriptToAddress(contractBytecodeScript, Network.REGTEST, 'p2sh32', true);
      const mainnetAddressP2sh20Tokens = scriptToAddress(contractBytecodeScript, Network.MAINNET, 'p2sh20', true);
      const testnetAddressP2sh20Tokens = scriptToAddress(contractBytecodeScript, Network.TESTNET4, 'p2sh20', true);
      const regtestAddressP2sh20Tokens = scriptToAddress(contractBytecodeScript, Network.REGTEST, 'p2sh20', true);

      const expectedMainnetAddressP2sh32 = 'bitcoincash:pv6dnl7ws66dzdk2wn5akmmyx0f4fztx56lqvszjuu52fsw3d23629h20jd0s';
      const expectedTestnetAddressP2sh32 = 'bchtest:pv6dnl7ws66dzdk2wn5akmmyx0f4fztx56lqvszjuu52fsw3d2362xsm3276z';
      const expectedRegtestAddressP2sh32 = 'bchreg:pv6dnl7ws66dzdk2wn5akmmyx0f4fztx56lqvszjuu52fsw3d2362n6fmdfd2';
      const expectedMainnetAddressP2sh20 = 'bitcoincash:pr4wzdh0h9d7fpu890lq8xz0c84cpv3nvyc27hzc7y';
      const expectedTestnetAddressP2sh20 = 'bchtest:pr4wzdh0h9d7fpu890lq8xz0c84cpv3nvyuc6sq0ec';
      const expectedRegtestAddressP2sh20 = 'bchreg:pr4wzdh0h9d7fpu890lq8xz0c84cpv3nvyxyv3ru67';
      const expectedMainnetAddressP2sh32Tokens = 'bitcoincash:rv6dnl7ws66dzdk2wn5akmmyx0f4fztx56lqvszjuu52fsw3d2362hykwtvkm';
      const expectedTestnetAddressP2sh32Tokens = 'bchtest:rv6dnl7ws66dzdk2wn5akmmyx0f4fztx56lqvszjuu52fsw3d23625r8snlrf';
      const expectedRegtestAddressP2sh32Tokens = 'bchreg:rv6dnl7ws66dzdk2wn5akmmyx0f4fztx56lqvszjuu52fsw3d2362pf465g5p';
      const expectedMainnetAddressP2sh20Tokens = 'bitcoincash:rr4wzdh0h9d7fpu890lq8xz0c84cpv3nvylqdfv7ph';
      const expectedTestnetAddressP2sh20Tokens = 'bchtest:rr4wzdh0h9d7fpu890lq8xz0c84cpv3nvymjfwwfxt';
      const expectedRegtestAddressP2sh20Tokens = 'bchreg:rr4wzdh0h9d7fpu890lq8xz0c84cpv3nvypwl0d69d';

      expect(mainnetAddressP2sh32).toEqual(expectedMainnetAddressP2sh32);
      expect(testnetAddressP2sh32).toEqual(expectedTestnetAddressP2sh32);
      expect(regtestAddressP2sh32).toEqual(expectedRegtestAddressP2sh32);
      expect(mainnetAddressP2sh20).toEqual(expectedMainnetAddressP2sh20);
      expect(testnetAddressP2sh20).toEqual(expectedTestnetAddressP2sh20);
      expect(regtestAddressP2sh20).toEqual(expectedRegtestAddressP2sh20);
      expect(mainnetAddressP2sh32Tokens).toEqual(expectedMainnetAddressP2sh32Tokens);
      expect(testnetAddressP2sh32Tokens).toEqual(expectedTestnetAddressP2sh32Tokens);
      expect(regtestAddressP2sh32Tokens).toEqual(expectedRegtestAddressP2sh32Tokens);
      expect(mainnetAddressP2sh20Tokens).toEqual(expectedMainnetAddressP2sh20Tokens);
      expect(testnetAddressP2sh20Tokens).toEqual(expectedTestnetAddressP2sh20Tokens);
      expect(regtestAddressP2sh20Tokens).toEqual(expectedRegtestAddressP2sh20Tokens);
    });
  });

  describe('calculateDust', () => {
    it('should return bigint dust thresholds with or without amount and token details', () => {
      const p2pkhDust = calculateDust({ to: aliceAddress });
      const tokenDust = calculateDust({ to: aliceTokenAddress, token: randomToken() });

      expect(p2pkhDust).toBe(546n);
      expect(calculateDust({ to: aliceAddress, amount: 100_000n })).toBe(p2pkhDust);
      expect(tokenDust).toBeGreaterThan(p2pkhDust);
    });
  });

  describe('InsufficientFundsError in UTXO gathering', () => {
    it('should throw InsufficientFundsError with shortfall details for BCH and fungible tokens', () => {
      const bchUtxos = [randomUtxo({ satoshis: 1_000n })];
      expect(() => gatherBchUtxos(bchUtxos, 2_500n)).toThrow(InsufficientFundsError);
      try {
        gatherBchUtxos(bchUtxos, 2_500n);
      } catch (error) {
        expect(error).toMatchObject({ required: 2_500n, available: 1_000n, shortfall: 1_500n, tokenCategory: undefined });
      }

      const token = randomToken({ amount: 400n });
      const tokenUtxos = [randomUtxo({ token })];
      try {
        gatherFungibleTokenUtxos(tokenUtxos, token.category, 1_000n);
      } catch (error) {
        expect(error).toBeInstanceOf(InsufficientFundsError);
        expect(error).toMatchObject({
          required: 1_000n,
          available: 400n,
          shortfall: 600n,
          tokenCategory: token.category,
        });
      }
    });
  });

  describe('toTxid and getOutputsAsUtxos', () => {
    it('should return txid and spendable UTXOs (excluding OP_RETURN with preserved vout) for chaining', async () => {
      const mockProvider = new MockNetworkProvider();
      const token = randomToken({ amount: 500n });
      const inputUtxo = mockProvider.addUtxo(aliceTokenAddress, randomUtxo({ satoshis: 10_000n, token }));
      const aliceUnlocker = new SignatureTemplate(alicePriv).unlockP2PKH();

      const tx1 = new TransactionBuilder({ provider: mockProvider })
        .addInput(inputUtxo, aliceUnlocker)
        .addOpReturnOutput(['memo'])
        .addOutput({ to: aliceTokenAddress, amount: 8_000n, token });

      const tx1Hex = tx1.build();
      const tx1Bytes = hexToBin(tx1Hex);
      const expectedTxid = toTxid(tx1Hex);
      const outputsAsUtxos = getOutputsAsUtxos(tx1Hex);

      expect(toTxid(tx1Bytes)).toBe(expectedTxid);
      expect(getOutputsAsUtxos(tx1Bytes)).toEqual(outputsAsUtxos);
      expect(outputsAsUtxos).toHaveLength(1);
      expect(outputsAsUtxos[0]).toMatchObject({ txid: expectedTxid, vout: 1, satoshis: 8_000n, token });

      const tx1Details = await tx1.send();
      expect(tx1Details.txid).toBe(expectedTxid);

      // Chained transaction directly spends the UTXO returned by getOutputsAsUtxos()
      const tx2 = new TransactionBuilder({ provider: mockProvider })
        .addInput(outputsAsUtxos[0], aliceUnlocker)
        .addOutput({ to: aliceTokenAddress, amount: 7_000n, token });
      const tx2Hex = tx2.build();
      await expect(tx2.send()).resolves.toMatchObject({ txid: toTxid(tx2Hex) });
    });

    it('should throw on invalid hex or malformed transaction bytes', () => {
      expect(() => toTxid('not-hex')).toThrow('Invalid transaction hex');
      expect(() => getOutputsAsUtxos('not-hex')).toThrow('Invalid transaction hex');
      expect(() => toTxid('deadbeef')).toThrow('Invalid transaction');
      expect(() => getOutputsAsUtxos(new Uint8Array([0x01, 0x02]))).toThrow('Invalid transaction');
    });
  });

  describe('isVersionAtLeast', () => {
    it('should match standard release and prerelease boundaries', () => {
      expect(isVersionAtLeast('0.6.9', 0, 7, 0)).toBe(false);
      expect(isVersionAtLeast('0.7.0-next.0', 0, 7, 0)).toBe(false);
      expect(isVersionAtLeast('0.7.0', 0, 7, 0)).toBe(true);
      expect(isVersionAtLeast('0.7.1-next.0', 0, 7, 0)).toBe(true);

      expect(isVersionAtLeast('0.10.5', 0, 11, 0)).toBe(false);
      expect(isVersionAtLeast('0.11.0-next.0', 0, 11, 0)).toBe(false);
      expect(isVersionAtLeast('0.11.0-beta.1', 0, 11, 0)).toBe(false);
      expect(isVersionAtLeast('0.11.0-next.0+build.1', 0, 11, 0)).toBe(false);
      expect(isVersionAtLeast('0.11.0', 0, 11, 0)).toBe(true);
      expect(isVersionAtLeast('0.11.0+build.1', 0, 11, 0)).toBe(true);
      expect(isVersionAtLeast('0.11.1-next.0', 0, 11, 0)).toBe(true);
      expect(isVersionAtLeast('0.11.1-01a', 0, 11, 0)).toBe(true);
      expect(isVersionAtLeast('0.14.0-next.0', 0, 11, 0)).toBe(true);
      expect(isVersionAtLeast('0.14.0-next.7', 0, 11, 0)).toBe(true);
      expect(isVersionAtLeast('0.14.1', 0, 11, 0)).toBe(true);
      expect(isVersionAtLeast('0.15.0-next.0', 0, 11, 0)).toBe(true);
      expect(isVersionAtLeast('1.0.0-next.0', 0, 11, 0)).toBe(true);
      expect(isVersionAtLeast('1.0.0', 0, 11, 0)).toBe(true);

      expect(isVersionAtLeast('0.99.99', 1, 0, 0)).toBe(false);
      expect(isVersionAtLeast('0.11.1', 0, 11, 2)).toBe(false);
      expect(isVersionAtLeast('0.11.2', 0, 11, 2)).toBe(true);
      expect(isVersionAtLeast(`0.14.0-${'a'.repeat(249)}`, 0, 11, 0)).toBe(true);
    });

    it('should accept trimmed strings, optional lowercase v prefix, and build metadata', () => {
      expect(isVersionAtLeast('v0.11.0', 0, 11, 0)).toBe(true);
      expect(isVersionAtLeast('  0.14.0  ', 0, 11, 0)).toBe(true);
      expect(isVersionAtLeast('0.14.0+build.1', 0, 11, 0)).toBe(true);
      expect(isVersionAtLeast('v0.15.0-next.0+meta', 0, 11, 0)).toBe(true);
    });

    it('should return false for malformed, oversized, or non-string inputs', () => {
      const invalidVersions = [
        '',
        'invalid',
        '0.11',
        '0.11.0.0',
        '0.011.0',
        '0.11.0-',
        '0.11.0+',
        '0.11.0-next..1',
        '0.11.0-next.01',
        '=0.11.0',
        'vv0.11.0',
        'V0.14.0',
        'v 0.14.0',
        '-1.0.0',
        '0.11.0x',
        '1e2.0.0',
        '99999999999999999999.0.0',
        `0.14.0-${'a'.repeat(250)}`,
      ];

      for (const invalid of invalidVersions) {
        expect(isVersionAtLeast(invalid, 0, 11, 0), `expected false for '${invalid}'`).toBe(false);
      }

      expect(isVersionAtLeast(undefined as unknown as string, 0, 11, 0)).toBe(false);
      expect(isVersionAtLeast(null as unknown as string, 0, 11, 0)).toBe(false);
      expect(isVersionAtLeast(123 as unknown as string, 0, 11, 0)).toBe(false);
    });
  });
});
