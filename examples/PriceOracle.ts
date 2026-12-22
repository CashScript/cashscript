import { padMinimallyEncodedVmNumber, flattenBinArray } from '@bitauth/libauth';
import { encodeInt, sha256 } from '@cashscript/utils';
import { SignatureAlgorithm, SignatureTemplate } from 'cashscript';

export class PriceOracle {
  constructor(public privateKey: Uint8Array) { }

  // Encode a lockHeight and bchUsdPrice into a byte sequence of 8 bytes (4 bytes per value)
  // The contract compares lockHeight to tx.time, so this is the result of getLocktimeHeight(), not the block height
  createMessage(lockHeight: bigint, bchUsdPrice: bigint): Uint8Array {
    const encodedLockHeight = padMinimallyEncodedVmNumber(encodeInt(lockHeight), 4);
    const encodedBchUsdPrice = padMinimallyEncodedVmNumber(encodeInt(bchUsdPrice), 4);

    return flattenBinArray([encodedLockHeight, encodedBchUsdPrice]);
  }

  signMessage(message: Uint8Array, signatureAlgorithm: SignatureAlgorithm = SignatureAlgorithm.SCHNORR): Uint8Array {
    const signatureTemplate = new SignatureTemplate(this.privateKey, undefined, signatureAlgorithm);
    return signatureTemplate.signMessageHash(sha256(message));
  }
}
