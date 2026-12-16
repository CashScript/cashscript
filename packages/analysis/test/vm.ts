// A small transaction harness over the SDK's MockNetworkProvider, for the VM-differential test: build a transaction
// that spends one or more inputs of a contract and evaluate it with the VM, as a node would.
import {
  binToHex,
  cashAddressToLockingBytecode,
  decodeTransaction,
  encodeCashAddress,
  hash160,
  hexToBin,
  secp256k1,
  sha256,
} from '@bitauth/libauth';
import type { Fields, TxEnv } from './evaluate.js';
import { compileFile, compileString } from 'cashc';
import {
  type Artifact,
  Contract,
  MockNetworkProvider,
  randomUtxo,
  SighashType,
  SignatureAlgorithm,
  SignatureTemplate,
  type TokenDetails,
  TransactionBuilder,
} from 'cashscript';

export interface Actor {
  pub: Uint8Array;
  pkh: Uint8Array;
  address: string;
  tokenAddress: string;
  template: SignatureTemplate;
  // an ECDSA signer, for OP_CHECKMULTISIG (which takes ECDSA signatures)
  ecdsa: SignatureTemplate;
}

// deterministic throwaway keys
function actor(label: string): Actor {
  const priv = sha256.hash(new TextEncoder().encode(`vm-differential test key: ${label}`));
  const pub = secp256k1.derivePublicKeyCompressed(priv) as Uint8Array;
  const pkh = hash160(pub);
  const encode = (type: 'p2pkh' | 'p2pkhWithTokens'): string =>
    encodeCashAddress({ prefix: 'bchtest', type, payload: pkh, throwErrors: true }).address;
  return {
    pub,
    pkh,
    address: encode('p2pkh'),
    tokenAddress: encode('p2pkhWithTokens'),
    template: new SignatureTemplate(priv),
    ecdsa: new SignatureTemplate(priv, SighashType.SIGHASH_ALL | SighashType.SIGHASH_UTXOS, SignatureAlgorithm.ECDSA),
  };
}

// A data signature by `signer` over `message` (hex), as OP_CHECKDATASIG verifies it: over the SHA-256 of the message
export const dataSignature = (signer: Actor, message: string): Uint8Array =>
  signer.template.signMessageHash(sha256.hash(hexToBin(message)));

export const alice = actor('alice');
export const bob = actor('bob');
export const mallory = actor('mallory');

// categories made of one repeated byte read the same in either byte order
export const CAT = 'aa'.repeat(32);
export const CAT2 = 'bb'.repeat(32);

export const nft = (
  commitment: string,
  capability: 'none' | 'mutable' | 'minting' = 'none',
  category = CAT,
  amount = 0n,
): TokenDetails => ({
  category,
  amount,
  nft: { capability, commitment },
});
export const ft = (amount: bigint, category = CAT): TokenDetails => ({ category, amount });

export interface InputSpec {
  // an input of the contract (unlocked with the function under test), or of an actor (P2PKH)
  self?: boolean;
  from?: Actor;
  sats?: bigint;
  token?: TokenDetails;
  sequence?: number;
}

export interface OutputSpec {
  to: Actor | 'self';
  amount: bigint;
  token?: TokenDetails;
  // an OP_RETURN output with these chunks instead
  opReturn?: string[];
}

export interface TxSpec {
  // the contract source, or a .cash file (for contracts with imports)
  src?: string;
  file?: string;
  fn: string;
  ctor?: unknown[];
  args?: unknown[];
  inputs: InputSpec[];
  outputs: OutputSpec[];
  locktime?: number;
}

const artifacts = new Map<string, Artifact>();
const quiet = { warningListener: (): void => undefined };

export function artifactOf(spec: Pick<TxSpec, 'src' | 'file'>): Artifact {
  const cacheKey = spec.file ?? spec.src!;
  if (!artifacts.has(cacheKey))
    artifacts.set(cacheKey, spec.file ? compileFile(spec.file, quiet) : compileString(spec.src!, quiet));
  return artifacts.get(cacheKey)!;
}

// A contract with the same constructor and functions that accepts any spend: a mutated transaction it accepts is
// valid in every respect other than the checks of the contract under test
export function permissiveTwin(spec: TxSpec): string {
  const artifact = artifactOf(spec);
  const params = (inputs: ReadonlyArray<{ type: string; name: string }>): string =>
    inputs.map((p) => `${p.type} ${p.name}`).join(', ');
  const functions = artifact.abi.map((f) => `function ${f.name}(${params(f.inputs)}) { require(1 == 1); }`).join(' ');
  return `contract Twin(${params(artifact.constructorInputs)}) { ${functions} }`;
}

// The require statement that failed, when the SDK can tell (its line in the contract or helper source and text)
export interface Failure {
  line: number | null;
  statement: string;
}

export type Outcome = { accepted: true; env: TxEnv } | { accepted: false; reason: string; failure?: Failure };

// Build the transaction and evaluate it with the VM. With `attribute`, a rejected transaction is also run through
// the SDK's debugger to find the failing require statement.
export async function evaluate(spec: TxSpec, attribute = false): Promise<Outcome> {
  const provider = new MockNetworkProvider();
  const contract = new Contract(artifactOf(spec), (spec.ctor ?? []) as never[], { provider });
  const builder = new TransactionBuilder({ provider, allowImplicitFungibleTokenBurn: true });
  const sources = spec.inputs.map((input) => addInput(builder, provider, contract, spec, input));
  for (const output of spec.outputs) {
    if (output.opReturn) {
      builder.addOpReturnOutput(output.opReturn);
      continue;
    }
    const to = output.to === 'self' ? contract : output.to;
    builder.addOutput({ to: output.token ? to.tokenAddress : to.address, amount: output.amount, token: output.token });
  }
  builder.setLocktime(spec.locktime ?? 0);
  let hex: string;
  try {
    hex = builder.build();
    await provider.sendRawTransaction(hex);
  } catch (error) {
    const reason = String((error as Error).message ?? error).split('\n')[0];
    return { accepted: false, reason, failure: attribute ? failingRequire(builder) : undefined };
  }
  return { accepted: true, env: environment(spec, hex, sources) };
}

function failingRequire(builder: TransactionBuilder): Failure | undefined {
  try {
    builder.debug();
    return undefined;
  } catch (error) {
    const message = String((error as Error).message ?? error);
    const line = /:(\d+) Require statement failed/.exec(message);
    if (!line) return undefined;
    return { line: Number(line[1]), statement: /Failing statement: (.*)/.exec(message)?.[1] ?? '' };
  }
}

// The fields of every input and output as the VM sees them, and the arguments, for evaluating claims
function environment(spec: TxSpec, hex: string, sources: Fields[]): TxEnv {
  const tx = decodeTransaction(hexToBin(hex));
  if (typeof tx === 'string') throw new Error(tx);
  const artifact = artifactOf(spec);
  const params: TxEnv['params'] = {};
  const signers: TxEnv['signers'] = {};
  const value = (v: unknown): bigint | string | boolean =>
    v instanceof Uint8Array ? binToHex(v) : typeof v === 'bigint' || typeof v === 'boolean' ? v : String(v);
  artifact.constructorInputs.forEach((p, i) => (params[p.name] = value(spec.ctor?.[i])));
  artifact.abi
    .find((f) => f.name === spec.fn)!
    .inputs.forEach((p, i) => {
      const arg = spec.args?.[i];
      if (arg instanceof SignatureTemplate) signers[p.name] = binToHex(arg.publicKey);
      else params[p.name] = value(arg);
    });
  const outputs = tx.outputs.map((o) =>
    fields(binToHex(o.lockingBytecode), o.valueSatoshis, o.token && { ...o.token, category: binToHex(o.token.category) }),
  );
  const inputs = sources.map((source, i) => ({
    ...source,
    // OP_OUTPOINTTXHASH pushes the hash in the reverse of libauth's (display) order
    outpointTransactionHash: binToHex(tx.inputs[i].outpointTransactionHash.slice().reverse()),
    outpointIndex: BigInt(tx.inputs[i].outpointIndex),
    sequenceNumber: BigInt(tx.inputs[i].sequenceNumber),
    unlockingBytecode: binToHex(tx.inputs[i].unlockingBytecode),
  }));
  return {
    signers,
    inputs,
    outputs,
    active: spec.inputs.findIndex((i) => i.self),
    locktime: BigInt(tx.locktime),
    version: BigInt(tx.version),
    params,
  };
}

const CAPABILITY_BYTE = { none: '', mutable: '01', minting: '02' };

function fields(
  lockingBytecode: string,
  value: bigint,
  token:
    | {
        category: string;
        amount: bigint;
        nft?: { capability: 'none' | 'mutable' | 'minting'; commitment: Uint8Array | string };
      }
    | undefined,
): Fields {
  const commitment = token?.nft
    ? typeof token.nft.commitment === 'string'
      ? token.nft.commitment
      : binToHex(token.nft.commitment)
    : '';
  return {
    value,
    lockingBytecode,
    tokenCategory: token ? token.category + (token.nft ? CAPABILITY_BYTE[token.nft.capability] : '') : '',
    tokenAmount: token?.amount ?? 0n,
    nftCommitment: commitment,
  };
}

function addInput(
  builder: TransactionBuilder,
  provider: MockNetworkProvider,
  contract: Contract,
  spec: TxSpec,
  input: InputSpec,
): Fields {
  const sats = input.sats ?? 100_000n;
  const utxo = (address: string): ReturnType<MockNetworkProvider['addUtxo']> =>
    provider.addUtxo(address, randomUtxo({ satoshis: sats, token: input.token }));
  const owner = input.self ? contract : (input.from ?? mallory);
  const address = input.token ? owner.tokenAddress : owner.address;
  const options = input.sequence === undefined ? undefined : { sequence: input.sequence };
  if (input.self) builder.addInput(utxo(address), contract.unlock[spec.fn](...((spec.args ?? []) as never[])), options);
  else builder.addInput(utxo(address), (owner as Actor).template.unlockP2PKH(), options);
  const locking = cashAddressToLockingBytecode(address);
  if (typeof locking === 'string') throw new Error(locking);
  return fields(binToHex(locking.bytecode), sats, input.token);
}
