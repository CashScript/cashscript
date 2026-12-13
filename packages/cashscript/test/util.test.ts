import { binToHex } from '@bitauth/libauth';
import { asmToBytecode, asmToScript, bytecodeToAsm, placeholder } from '@cashscript/utils';
import {
  InsufficientFundsError,
  calculateDust,
  gatherBchUtxos,
  gatherFungibleTokenUtxos,
  randomToken,
  randomUtxo,
} from '../src/index.js';
import { scriptToAddress, createUnlockingBytecode, getInputSize } from '../src/utils.js';
import { Network } from '../src/interfaces.js';
import { aliceAddress, alicePkh, alicePub, aliceTokenAddress } from './fixture/vars.js';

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
});
