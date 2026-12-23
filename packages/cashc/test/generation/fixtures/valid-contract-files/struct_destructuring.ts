import { Fixture } from '../../fixture-utils.js';

export const fixtures: Fixture[] = [
  {
    artifact: {
      contractName: 'StructDestructuring',
      constructorInputs: [],
      abi: [
        { name: 'repay', inputs: [{ name: 'payment', type: 'int' }] },
        { name: 'checkPrefix', inputs: [{ name: 'state', type: 'bytes8', struct: 'LoanState' }] },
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
        // function repay
        'OP_DUP OP_0 OP_NUMEQUAL OP_IF '
        // LoanState { constant id, debt, redeemed } = LoanState.check(tx.inputs[0].nftCommitment);
        + 'OP_0 OP_UTXOTOKENCOMMITMENT OP_SIZE OP_8 OP_NUMEQUALVERIFY OP_1 OP_SPLIT OP_6 OP_SPLIT '
        // require(redeemed == 0x00);
        + 'OP_DUP 00 OP_EQUALVERIFY '
        // int newDebt = int(debt) - payment;
        + 'OP_SWAP OP_BIN2NUM OP_4 OP_ROLL OP_SUB '
        // require(newDebt >= 0);
        + 'OP_DUP OP_0 OP_GREATERTHANOREQUAL OP_VERIFY '
        // LoanState next = LoanState({ id: id, debt: toPaddedBytes(newDebt, 6), redeemed: redeemed });
        + 'OP_ROT OP_SWAP OP_6 OP_NUM2BIN OP_CAT OP_SWAP OP_CAT '
        // require(tx.outputs[0].nftCommitment == next);
        + 'OP_0 OP_OUTPUTTOKENCOMMITMENT OP_EQUAL OP_NIP '
        // function checkPrefix
        + 'OP_ELSE OP_1 OP_NUMEQUALVERIFY '
        // Implicit parameter type enforcement
        + 'OP_SIZE OP_8 OP_EQUALVERIFY '
        // LoanState { id: loanId, unused debt } = state;
        + 'OP_1 OP_SPLIT OP_6 OP_SPLIT OP_2DROP '
        // require(loanId == 0x01);
        + 'OP_1 OP_EQUAL OP_ENDIF',
      fingerprint: 'ede7b5fe30257ac1035a78e86444995d096bdf49b80d517c0d01a39389e89922',
      debug: {
        bytecode: '76009c6300cf82589d517f567f760100887c81547a947600a2697b7c56807e7c7e00d2877767519d825888517f567f6d518768',
        sourceMap:
          '8:4:20:5;;;;9:78:9:79;:68::94:1;:52::95;::::0;::::1;:8::96:0;::::1;::::0;::::1;10:16:10:24:0;:28::32;:8::34:1;11:26:11:30:0;:22::31:1;:34::41:0;;:22:::1;12:16:12:23:0;:27::28;:16:::1;:8::30;15:16:15:18:0;16:32:16:39;:41::42;:18::43:1;14:25:18:10;17:22:17:30:0;14:25:18:10:1;19:27:19:28:0;:16::43:1;:8::53;8:32:20:5;:4;22::25::0;;:25:22:40;;;23:8:23:54;::::1;::::0;::::1;;24:26:24:30:0;:8::32:1;7:0:26:1',
        logs: [],
        requires: [
          { ip: 8, line: 9, message: "Struct 'LoanState' requires exactly 8 bytes" },
          { ip: 15, line: 10 },
          { ip: 24, line: 12 },
          { ip: 35, line: 19 },
          { ip: 49, line: 24 },
        ],
        sourceTags: '35:35:sc;39:41:pv',
      },
    },
  },
];
