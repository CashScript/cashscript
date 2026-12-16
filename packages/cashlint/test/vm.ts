// A small transaction harness over the SDK's MockNetworkProvider, for the VM-differential test: build a transaction
// that spends one or more inputs of a contract and evaluate it with the VM, as a node would.
import { hash160, secp256k1, sha256, encodeCashAddress } from '@bitauth/libauth';
import { compileFile, compileString } from 'cashc';
import {
  type Artifact,
  Contract,
  MockNetworkProvider,
  randomUtxo,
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
}

// deterministic throwaway keys
function actor(label: string): Actor {
  const priv = sha256.hash(new TextEncoder().encode(`cashlint vm-differential test key: ${label}`));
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
  };
}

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
  const params = (inputs: Array<{ type: string; name: string }>): string =>
    inputs.map((p) => `${p.type} ${p.name}`).join(', ');
  const functions = artifact.abi.map((f) => `function ${f.name}(${params(f.inputs)}) { require(1 == 1); }`).join(' ');
  return `contract Twin(${params(artifact.constructorInputs)}) { ${functions} }`;
}

export type Outcome = { accepted: true } | { accepted: false; reason: string };

export async function evaluate(spec: TxSpec): Promise<Outcome> {
  const provider = new MockNetworkProvider();
  const contract = new Contract(artifactOf(spec), (spec.ctor ?? []) as never[], { provider });
  const builder = new TransactionBuilder({ provider, allowImplicitFungibleTokenBurn: true });
  for (const input of spec.inputs) addInput(builder, provider, contract, spec, input);
  for (const output of spec.outputs) {
    if (output.opReturn) {
      builder.addOpReturnOutput(output.opReturn);
      continue;
    }
    const to = output.to === 'self' ? contract : output.to;
    builder.addOutput({ to: output.token ? to.tokenAddress : to.address, amount: output.amount, token: output.token });
  }
  try {
    await provider.sendRawTransaction(builder.build());
    return { accepted: true };
  } catch (error) {
    return { accepted: false, reason: String((error as Error).message ?? error).split('\n')[0] };
  }
}

function addInput(
  builder: TransactionBuilder,
  provider: MockNetworkProvider,
  contract: Contract,
  spec: TxSpec,
  input: InputSpec,
): void {
  const utxo = (address: string): ReturnType<MockNetworkProvider['addUtxo']> =>
    provider.addUtxo(address, randomUtxo({ satoshis: input.sats ?? 100_000n, token: input.token }));
  if (input.self) {
    const unlock = contract.unlock[spec.fn](...((spec.args ?? []) as never[]));
    builder.addInput(utxo(input.token ? contract.tokenAddress : contract.address), unlock);
    return;
  }
  const owner = input.from ?? mallory;
  builder.addInput(utxo(input.token ? owner.tokenAddress : owner.address), owner.template.unlockP2PKH());
}
