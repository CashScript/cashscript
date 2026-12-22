import { bigIntToVmNumber, encodeDataPush, flattenBinArray, type AuthenticationProgramBch } from '@bitauth/libauth';
import { asmToBytecode, type Artifact } from '@cashscript/utils';
import type { VmMetrics } from './types.js';
import { encodeP2sh32LockingBytecode, encodeP2shUnlockingBytecode, measureProgram, type BenchmarkVm } from './vm.js';

// vk_x = IC0 + 123456789 * IC1 + 987654321 * IC2, from bn254-vkx/vkx_vectors.json in mr-zwets/bch-zk-verifiers
const VKX_CONSTRUCTOR_ARGS = [
  9749522656125667161218610527789566824082547561737311503154242585977001677528n,
  11261491184979604396731387498248109768593573743752840655503305098314920652045n,
];
const VKX_PUBLIC_INPUTS = [123456789n, 987654321n];

// Miller loop of (3 * G1, 5 * G2): Q, P and the 12 limbs of the result, calculated with bn254.pairing(P, Q, false) from
// @noble/curves (the same vector as singleton/bn254/miller.mjs in mr-zwets/bch-zk-verifiers)
const MILLER_ARGS = [
  20954117799226682825035885491234530437475518021362091509513177301640194298072n,
  4540444681147253467785307942530223364530218361853237193970751657229138047649n,
  21508930868448350162258892668132814424284302804699005394342512102884055673846n,
  11631839690097995216017572651900167465857396346217730511548857041925508482915n,
  3353031288059533942658390886683067124040920775575537747144343083137631628272n,
  19321533766552368860946552437480515441416830039777911637913418824951667761761n,
  8091687481215784285721580547491081514344011704823314338494030814312474942653n,
  10410152836669654929072350698962004404979597616678850648526281992188806919834n,
  1542712556981427678996195864475540711701385435252244649208908989012925376856n,
  15616732332746310476632777057114768102229555898186079008508776194735096449627n,
  4424263114168727543430715226404643018254029451549832205712048693739684853175n,
  19291488866028913812722920239615892840897452579845951455543807447167341888401n,
  3679858131205915554943926543166043067336510174364112857719175500502179092698n,
  9467293476006426423376784620785189670211330997823718648241489300946069816742n,
  7359397136859069510044047556263656008133036781654899902067943292269608702385n,
  5256407823453734126279307607458077584550193099696717693482119581189507471774n,
  16299178378755937724054095469221552134599808667962230616814744555041950228632n,
  17642511638940184036981439648816990379610219970780106943213697905681198336040n,
];

export function benchmarkVkxVm(vm: BenchmarkVm, artifact: Artifact): VmMetrics {
  const functionArgs = [new Uint8Array(), ...VKX_PUBLIC_INPUTS.map(bigIntToVmNumber)]; // empty zeroPadding
  return measureZkContract(vm, artifact, VKX_CONSTRUCTOR_ARGS.map(bigIntToVmNumber), functionArgs);
}

export function benchmarkMillerVm(vm: BenchmarkVm, artifact: Artifact): VmMetrics {
  return measureZkContract(vm, artifact, [], MILLER_ARGS.map(bigIntToVmNumber));
}

function measureZkContract(
  vm: BenchmarkVm,
  artifact: Artifact,
  constructorArgs: Uint8Array[],
  functionArgs: Uint8Array[],
): VmMetrics {
  // CashScript expects the first argument on top of the stack, so arguments are pushed in reverse order
  const redeemScript = flattenBinArray([
    ...constructorArgs.toReversed().map((arg) => encodeDataPush(arg)),
    asmToBytecode(artifact.bytecode),
  ]);
  const unlockingBytecode = encodeP2shUnlockingBytecode(functionArgs.toReversed(), redeemScript);
  const name = `${artifact.contractName}.spend`;

  const { opCost, instructions, peakStackDepth } = measureProgram(
    vm,
    name,
    buildProgram(redeemScript, unlockingBytecode),
    redeemScript,
  );
  return { name, opCost, instructions, peakStackDepth };
}

function buildProgram(redeemScript: Uint8Array, unlockingBytecode: Uint8Array): AuthenticationProgramBch {
  return {
    inputIndex: 0,
    sourceOutputs: [{ lockingBytecode: encodeP2sh32LockingBytecode(redeemScript), valueSatoshis: 10_000n }],
    transaction: {
      version: 2,
      locktime: 0,
      inputs: [{ outpointIndex: 0, outpointTransactionHash: new Uint8Array(32), sequenceNumber: 0, unlockingBytecode }],
      outputs: [{ lockingBytecode: Uint8Array.of(0x6a), valueSatoshis: 0n }],
    },
  };
}
