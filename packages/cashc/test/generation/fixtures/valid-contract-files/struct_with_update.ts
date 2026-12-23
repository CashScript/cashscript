import { Fixture } from '../../fixture-utils.js';

export const fixtures: Fixture[] = [
  {
    artifact: {
      contractName: 'StructWithUpdate',
      constructorInputs: [],
      abi: [
        {
          name: 'updateMiddle',
          inputs: [
            { name: 'loan', type: 'bytes8', struct: 'LoanState' },
            { name: 'newDebt', type: 'bytes6' },
          ],
        },
        {
          name: 'updateEdges',
          inputs: [
            { name: 'loan', type: 'bytes8', struct: 'LoanState' },
            { name: 'newId', type: 'bytes1' },
            { name: 'newRedeemed', type: 'bytes1' },
          ],
        },
      ],
      structs: [
        {
          name: 'LoanState',
          fields: [
            { name: 'id', type: 'bytes1', size: 1, offset: 0 },
            { name: 'debt', type: 'bytes6', size: 6, offset: 1 },
            { name: 'redeemed', type: 'bytes1', size: 1, offset: 7 },
          ],
          fixedSize: 8,
          hasDynamicTail: false,
        },
      ],
      bytecode:
        // function updateMiddle
        'OP_DUP OP_0 OP_NUMEQUAL OP_IF '
        // Implicit parameter type enforcement
        + 'OP_SWAP OP_SIZE OP_8 OP_EQUALVERIFY OP_ROT OP_SIZE OP_6 OP_EQUALVERIFY '
        // require(tx.outputs[0].nftCommitment == loan.with({ debt: newDebt }));
        + 'OP_0 OP_OUTPUTTOKENCOMMITMENT OP_2 OP_PICK OP_1 OP_SPLIT OP_DROP OP_ROT OP_CAT OP_ROT OP_7 OP_SPLIT OP_NIP OP_CAT OP_EQUAL OP_NIP '
        // function updateEdges
        + 'OP_ELSE OP_1 OP_NUMEQUALVERIFY '
        // Implicit parameter type enforcement
        + 'OP_SIZE OP_8 OP_EQUALVERIFY OP_SWAP OP_SIZE OP_1 OP_EQUALVERIFY OP_ROT OP_SIZE OP_1 OP_EQUALVERIFY '
        // LoanState a = loan.with({ id: newId }); LoanState b = a.with({ redeemed: newRedeemed });
        + 'OP_SWAP OP_ROT OP_1 OP_SPLIT OP_NIP OP_CAT OP_7 OP_SPLIT OP_DROP OP_SWAP OP_CAT '
        // require(tx.outputs[0].nftCommitment == b);
        + 'OP_0 OP_OUTPUTTOKENCOMMITMENT OP_EQUAL OP_ENDIF',
      fingerprint: 'de198edc455a61f3db55169c37d12cc9ebf7dcbe8e8fc18269a723f9334f777c',
      debug: {
        bytecode:
          '76009c637c8258887b82568800d25279517f757b7e7b577f777e877767519d8258887c8251887b8251887c7b517f777e577f757c7e00d28768',
        sourceMap:
          '8:4:10:5;;;;:26:8:40;;;;:42::56;;;;9:27:9:28;:16::43:1;:47::51:0;;:::75;::::1;;:65::72:0;:47::75:1;:::51:0;:::75;::::1;;;:8::77;8:58:10:5;:4;12::16::0;;:25:12:39;;;:41::51;;;;:53::69;;;;13:38:13:43;:22::26;:::46;::::1;;;14::14:55:0;::::1;;:41::52:0;:22::55:1;15:27:15:28:0;:16::43:1;:8::50;7:0:17:1',
        logs: [],
        requires: [
          { ip: 27, line: 9 },
          { ip: 56, line: 15 },
        ],
        sourceTags: '4:7:pv;8:11:pv;27:27:sc;31:33:pv;34:37:pv;38:41:pv',
      },
    },
  },
];
