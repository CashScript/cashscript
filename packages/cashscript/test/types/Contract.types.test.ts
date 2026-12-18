/* eslint-disable */
import {
  Artifact,
  Contract,
  MockNetworkProvider,
  PureLibraryArtifact,
  SignatureTemplate,
  createPureEvaluator,
  evalPureFunction,
} from 'cashscript';
import p2pkhArtifact from '../fixture/p2pkh.artifact';
import p2pkhArtifactJsonNotConst from '../fixture/p2pkh.json' with { type: 'json' };
import announcementArtifact from '../fixture/announcement.artifact';
import hodlVaultArtifact from '../fixture/hodl_vault.artifact';
import transferWithTimeoutArtifact from '../fixture/transfer_with_timeout.artifact';
import { alicePkh, alicePriv, alicePub, bobPub, oraclePub } from '../fixture/vars';
import { binToHex } from '@bitauth/libauth';

interface ManualArtifactType extends Artifact {
  constructorInputs: [
    {
      name: 'pkh';
      type: 'bytes20';
    },
  ];
  abi: [
    {
      name: 'spend';
      inputs: [
        {
          name: 'pk';
          type: 'pubkey';
        },
        {
          name: 's';
          type: 'sig';
        },
      ];
    },
  ];
}

// Create a MockNetworkProvider for the tests
const provider = new MockNetworkProvider();

// describe('P2PKH contract | single constructor input | single function (2 args)')
{
  // describe('Constructor arguments')
  {
    // it('should not give type errors when using correct constructor inputs')
    new Contract(p2pkhArtifact, [alicePkh], { provider });
    new Contract(p2pkhArtifact, [binToHex(alicePkh)], { provider });

    // it('should give type errors when using empty constructor inputs')
    // @ts-expect-error
    new Contract(p2pkhArtifact, [], { provider });

    // it('should give type errors when using incorrect constructor input type')
    // @ts-expect-error
    new Contract(p2pkhArtifact, [1000n], { provider });

    // it('should give type errors when using incorrect constructor input length')
    // @ts-expect-error
    new Contract(p2pkhArtifact, [alicePkh, 1000n], { provider });

    // it('should not perform type checking when cast to any')
    new Contract(p2pkhArtifact as any, [alicePkh, 1000n], { provider });

    // it('should not perform type checking when cannot infer type')
    // Note: would be very nice if it *could* infer the type from static json
    new Contract(p2pkhArtifactJsonNotConst, [alicePkh, 1000n], { provider });

    // it('should perform type checking when manually specifying a type
    // @ts-expect-error
    new Contract<ManualArtifactType>(p2pkhArtifactJsonNotConst as any, [alicePkh, 1000n], { provider });

    // it('requires a provider to be passed')
    // @ts-expect-error
    new Contract(p2pkhArtifact, [alicePkh]);
  }

  // describe('Contract unlockers')
  {
    const contract = new Contract(p2pkhArtifact, [alicePkh], { provider });

    // it('should not give type errors when using correct function inputs')
    contract.unlock.spend(alicePub, new SignatureTemplate(alicePriv));

    // it('should give type errors when calling a function that does not exist')
    // @ts-expect-error
    contract.unlock.notAFunction();

    // it('should give type errors when using incorrect function input types')
    // @ts-expect-error
    contract.unlock.spend(1000n, true);

    // it('should give type errors when using incorrect function input length')
    // @ts-expect-error
    contract.unlock.spend(alicePub, new SignatureTemplate(alicePriv), 100n);
    // @ts-expect-error
    contract.unlock.spend(alicePub);

    // it('should not perform type checking when cast to any')
    const contractAsAny = new Contract(p2pkhArtifact as any, [alicePkh, 1000n], { provider });
    contractAsAny.unlock.notAFunction();
    contractAsAny.unlock.spend();
    contractAsAny.unlock.spend(1000n, true);

    // it('should not perform type checking when cannot infer type')
    // Note: would be very nice if it *could* infer the type from static json
    const contractFromUnknown = new Contract(p2pkhArtifactJsonNotConst, [alicePkh, 1000n], { provider });
    contractFromUnknown.unlock.notAFunction();
    contractFromUnknown.unlock.spend();
    contractFromUnknown.unlock.spend(1000n, true);

    // it('should give type errors when calling methods that do not exist on the returned object')
    // @ts-expect-error
    contract.unlock.spend().notAFunction();
    // @ts-expect-error
    contractAsAny.unlock.spend().notAFunction();
    // @ts-expect-error
    contractFromUnknown.unlock.spend().notAFunction();
  }

  // describe('Contract unlockers')
  {
    const contract = new Contract(p2pkhArtifact, [alicePkh], { provider });

    // it('should not give type errors when using correct function inputs')
    contract.unlock.spend(alicePub, new SignatureTemplate(alicePriv)).generateUnlockingBytecode;

    // it('should give type errors when calling a function that does not exist')
    // @ts-expect-error
    contract.unlock.notAFunction();

    // it('should give type errors when using incorrect function input types')
    // @ts-expect-error
    contract.unlock.spend(1000n, true);

    // it('should give type errors when using incorrect function input length')
    // @ts-expect-error
    contract.unlock.spend(alicePub, new SignatureTemplate(alicePriv), 100n);
    // @ts-expect-error
    contract.unlock.spend(alicePub);

    // it('should not perform type checking when cast to any')
    const contractAsAny = new Contract(p2pkhArtifact as any, [alicePkh, 1000n], { provider });
    contractAsAny.unlock.notAFunction().generateUnlockingBytecode;
    contractAsAny.unlock.spend();
    contractAsAny.unlock.spend(1000n, true);

    // it('should not perform type checking when cannot infer type')
    // Note: would be very nice if it *could* infer the type from static json
    const contractFromUnknown = new Contract(p2pkhArtifactJsonNotConst, [alicePkh, 1000n], { provider });
    contractFromUnknown.unlock.notAFunction().generateUnlockingBytecode;
    contractFromUnknown.unlock.spend();
    contractFromUnknown.unlock.spend(1000n, true);

    // it('should give type errors when calling methods that do not exist on the returned object')
    // @ts-expect-error
    contract.unlock.spend().notAFunction();
    // @ts-expect-error
    contractAsAny.unlock.spend().notAFunction();
    // @ts-expect-error
    contractFromUnknown.unlock.spend().notAFunction();
  }
}

// describe('Announcement contract | no constructor inputs | single function (no args)')
{
  // describe('Constructor arguments')
  {
    // it('should not give type errors when using correct constructor inputs')
    new Contract(announcementArtifact, [], { provider });

    // it('should give type errors when using incorrect constructor input length')
    // @ts-expect-error
    new Contract(announcementArtifact, [1000n], { provider });

    // it('should give type errors when passing in completely incorrect type')
    // @ts-expect-error
    new Contract(announcementArtifact, 'hello', { provider });
  }

  // describe('Contract unlockers')
  {
    // it('should not give type errors when using correct function inputs')
    const contract = new Contract(announcementArtifact, [], { provider });

    // it('should not give type errors when using correct function inputs')
    contract.unlock.announce();

    // it('should give type errors when calling a function that does not exist')
    // @ts-expect-error
    contract.unlock.notAFunction();

    // it('should give type errors when using incorrect function input length')
    // @ts-expect-error
    contract.unlock.announce('hello world');
  }
}

// describe('HodlVault contract | 4 constructor inputs | single function (3 args)')
{
  // describe('Constructor arguments')
  {
    // it('should not give type errors when using correct constructor inputs')
    new Contract(hodlVaultArtifact, [alicePub, binToHex(oraclePub), 1000n, 1000n], { provider });

    // it('should give type errors when using too few constructor inputs')
    // @ts-expect-error
    new Contract(hodlVaultArtifact, [alicePub, binToHex(oraclePub)], { provider });

    // it('should give type errors when using incorrect constructor input type')
    // @ts-expect-error
    new Contract(hodlVaultArtifact, [alicePub, binToHex(oraclePub), 1000n, 'hello'], { provider });
    // @ts-expect-error
    new Contract(hodlVaultArtifact, [alicePub, binToHex(oraclePub), true, 1000n], { provider });
  }
}

// describe('TransferWithTimeout contract | 3 constructor inputs | two functions (1 arg each)')
{
  // describe('Constructor arguments')
  {
    // it('should not give type errors when using correct constructor inputs')
    new Contract(transferWithTimeoutArtifact, [alicePub, bobPub, 100_000n], { provider });
  }

  // describe('Contract unlockers')
  {
    const contract = new Contract(transferWithTimeoutArtifact, [alicePub, bobPub, 100_000n], { provider });

    // it('should not give type errors when using correct function inputs')
    contract.unlock.transfer(new SignatureTemplate(alicePriv));
    contract.unlock.timeout(new SignatureTemplate(alicePriv));

    // it('should give type errors when calling a function that does not exist')
    // @ts-expect-error
    contract.unlock.notAFunction();

    // it('should give type errors when using incorrect function input types')
    // @ts-expect-error
    contract.unlock.transfer(1000n);
    // @ts-expect-error
    contract.unlock.timeout(true);

    // it('should give type errors when using incorrect function input length')
    // @ts-expect-error
    contract.unlock.transfer(new SignatureTemplate(alicePub), 100n);
    // @ts-expect-error
    contract.unlock.timeout();
  }
}

// describe('P2S contract')
{
  // describe('with inline contractType')
  {
    const contract = new Contract(transferWithTimeoutArtifact, [alicePub, bobPub, 100_000n], {
      provider,
      contractType: 'p2s',
    });

    // it('should give type errors when accessing address and tokenAddress')
    // @ts-expect-error
    console.log(contract.address);
    // @ts-expect-error
    console.log(contract.tokenAddress);

    // it('should give type errors when trying to compare contractType to p2sh32)
    // @ts-expect-error
    console.log(contract.contractType == 'p2sh32');
  }

  // describe('with options object')
  {
    const options = { provider, contractType: 'p2s' } as const;
    const contract = new Contract(transferWithTimeoutArtifact, [alicePub, bobPub, 100_000n], options);

    // it('should give type errors when accessing address and tokenAddress')
    // @ts-expect-error
    console.log(contract.address);
    // @ts-expect-error
    console.log(contract.tokenAddress);

    // it('should give type errors when trying to compare contractType to p2sh32)
    // @ts-expect-error
    console.log(contract.contractType == 'p2sh32');
  }

  // describe('without passed contractType')
  {
    const contract = new Contract(transferWithTimeoutArtifact, [alicePub, bobPub, 100_000n], { provider });

    // it('should NOT give type errors when accessing address and tokenAddress (default contractType is p2sh32)')
    console.log(contract.address);
    console.log(contract.tokenAddress);

    // it('should NOT give type errors when trying to compare contractType to p2sh32)
    console.log(contract.contractType == 'p2sh32');

    // it('should give type errors when trying to compare contractType to p2s)
    // @ts-expect-error
    console.log(contract.contractType == 'p2s');
  }
}

// describe('Pure Function Evaluation (#546) type inference')
{
  const pureArtifact = {
    contractName: 'TypedPureVault',
    constructorInputs: [{ name: 'minFee', type: 'int' }],
    abi: [
      {
        name: 'spend',
        inputs: [{ name: 'fee', type: 'int' }],
      },
    ],
    pureFunctions: [
      {
        name: 'divmod',
        inputs: [
          { name: 'a', type: 'int' },
          { name: 'b', type: 'int' },
        ],
        returns: [{ type: 'int' }, { type: 'int' }],
        bytecode: '',
      },
      {
        name: 'checkNonZero',
        inputs: [{ name: 'x', type: 'int' }],
        returns: [],
        bytecode: '',
      },
      {
        name: 'zeroArgConst',
        inputs: [],
        returns: [{ type: 'int' }],
        bytecode: '',
      },
      {
        name: 'verifySig',
        inputs: [
          { name: 's', type: 'sig' },
          { name: 'ds', type: 'datasig' },
          { name: 'pk', type: 'pubkey' },
        ],
        returns: [{ type: 'bool' }],
        bytecode: '',
      },
    ],
    bytecode: 'OP_1',
    source: '',
    compiler: { name: 'cashc', version: '0.14.1' },
    updatedAt: '2026-12-18T00:00:00.000Z',
  } as const;

  const contract = new Contract(pureArtifact, [100n], { provider });

  // contract.eval strongly infers parameter types and return types (tuple, void, 0-arg, bool)
  const [quotient, remainder]: [bigint, bigint] = contract.eval.divmod(17n, 5n);
  const voidRes: void = contract.eval.checkNonZero(1n);
  const answer: bigint = contract.eval.zeroArgConst();
  const verified: boolean = contract.eval.verifySig(new Uint8Array(65), new Uint8Array(64), alicePub);
  console.log(quotient, remainder, voidRes, answer, verified);

  // @ts-expect-error unknown pure function name on contract.eval (e.g. unused function omitted under 'used')
  contract.eval.unusedHelper();
  // @ts-expect-error wrong arg type on contract.eval
  contract.eval.divmod(17n, '5');
  // @ts-expect-error wrong arg count on contract.eval
  contract.eval.divmod(17n);
  // @ts-expect-error SignatureTemplate is not allowed for sig inputs in pure functions
  contract.eval.verifySig(new SignatureTemplate(alicePriv), new Uint8Array(64), alicePub);
  // @ts-expect-error wrong return type assignment from contract.eval
  const badReturn: string = contract.eval.zeroArgConst();
  // @ts-expect-error void pure function does not return bigint
  const badVoidReturn: bigint = contract.eval.checkNonZero(1n);
  console.log(badReturn, badVoidReturn);

  // Standalone createPureEvaluator & evalPureFunction typing + required-args soundness
  const standalone = createPureEvaluator(pureArtifact);
  const standaloneDiff: [bigint, bigint] = standalone.divmod(10n, 3n);
  const evalDirect: [bigint, bigint] = evalPureFunction(pureArtifact, 'divmod', [10n, 3n]);
  const evalZeroArgOmitted: bigint = evalPureFunction(pureArtifact, 'zeroArgConst');
  const evalZeroArgEmpty: bigint = evalPureFunction(pureArtifact, 'zeroArgConst', []);
  console.log(standaloneDiff, evalDirect, evalZeroArgOmitted, evalZeroArgEmpty);

  // @ts-expect-error omitting required args on non-nullary pure function
  evalPureFunction(pureArtifact, 'divmod');
  // @ts-expect-error wrong tuple arg types on evalPureFunction
  evalPureFunction(pureArtifact, 'divmod', [10n, '3']);
  // @ts-expect-error unknown function name on evalPureFunction
  evalPureFunction(pureArtifact, 'notDefined', []);

  // Artifacts without pureFunctions have empty eval maps
  const p2pkhContract = new Contract(p2pkhArtifact, [alicePkh], { provider });
  // @ts-expect-error p2pkhArtifact has no pureFunctions
  p2pkhContract.eval.anything();

  // Widened Artifact and PureLibraryArtifact allow dynamic access to eval and evalPureFunction
  const widenedArtifact = pureArtifact as unknown as Artifact;
  const widenedContract = new Contract(widenedArtifact, [100n], { provider });
  widenedContract.eval.divmod(10n, 3n);
  evalPureFunction(widenedArtifact, 'divmod', [10n, 3n]);
  evalPureFunction(widenedArtifact, 'zeroArgConst');

  const widenedLib = pureArtifact as unknown as PureLibraryArtifact;
  const widenedLibEval = createPureEvaluator(widenedLib);
  widenedLibEval.divmod(10n, 3n);
  evalPureFunction(widenedLib, 'zeroArgConst');
}
