import { Fixture } from '../../fixture-utils.js';

export const fixtures: Fixture[] = [
  {
    artifact: {
      contractName: 'StructBasic',
      constructorInputs: [{ name: 'initial', type: 'bytes40', struct: 'VaultState' }],
      abi: [
        {
          name: 'verify',
          inputs: [
            { name: 'next', type: 'bytes40', struct: 'VaultState' },
            { name: 'ownerSig', type: 'sig' },
          ],
        },
      ],
      structs: [
        {
          name: 'VaultState',
          fields: [
            { name: 'version', type: 'bytes1', size: 1, offset: 0 },
            { name: 'debt', type: 'bytes6', size: 6, offset: 1 },
            { name: 'owner', type: 'pubkey', size: 33, offset: 7 },
          ],
          fixedSize: 40,
          hasDynamicTail: false,
        },
      ],
      bytecode:
        // Implicit parameter type enforcement
        'OP_SWAP OP_SIZE 28 OP_EQUALVERIFY '
        // VaultState rebuilt = VaultState({ owner: next.owner, version: initial.version, debt: next.debt });
        + 'OP_SWAP OP_1 OP_SPLIT OP_DROP OP_OVER OP_7 OP_SPLIT OP_DROP OP_1 OP_SPLIT OP_NIP OP_CAT OP_OVER OP_7 OP_SPLIT OP_NIP OP_CAT '
        // require(rebuilt == next);
        + 'OP_OVER OP_EQUALVERIFY '
        // require(int(next.debt) > 0);
        + 'OP_DUP OP_7 OP_SPLIT OP_DROP OP_1 OP_SPLIT OP_NIP OP_BIN2NUM OP_0 OP_GREATERTHAN OP_VERIFY '
        // require(checkSig(ownerSig, next.owner));
        + 'OP_7 OP_SPLIT OP_NIP OP_CHECKSIG',
      fingerprint: 'fe2ac6f31f0efb745b89ac7f139609324ea3aee70c4f4b7e888e85f058a92420',
      debug: {
        bytecode: '7c820128887c517f7578577f75517f777e78577f777e788876577f75517f778100a069577f77ac',
        sourceMap:
          '8:20:8:35;;;;11:21:11:28;:::36;::::1;;12:18:12:22:0;:::27;::::1;;::::0;::::1;;9:29:13:10;10:19:10:23:0;:::29;::::1;;9:29:13:10;14:27:14:31:0;:8::33:1;15:20:15:24:0;:::29;::::1;;::::0;::::1;;:16::30;:33::34:0;:16:::1;:8::36;16:35:16:45:0;::::1;;:8::48',
        logs: [],
        requires: [
          { ip: 23, line: 14 },
          { ip: 34, line: 15 },
          { ip: 39, line: 16 },
        ],
        sourceTags: '0:3:pv',
      },
    },
  },
];
