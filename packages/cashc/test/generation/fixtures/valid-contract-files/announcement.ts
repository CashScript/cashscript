import { Fixture } from '../../fixture-utils.js';

export const fixtures: Fixture[] = [
  {
    artifact: {
      contractName: 'Announcement',
      constructorInputs: [],
      abi: [{ name: 'announce', inputs: [] }],
      bytecode:
        // require(tx.inputs.length == 1)
        'OP_TXINPUTCOUNT OP_1 OP_NUMEQUALVERIFY '
        // bytes announcement = new LockingBytecodeNullData(...)
        + '6a 026d02 OP_CAT '
        + '4c624120636f6e7472616374206d6179206e6f7420696e6a75726520612068756d616e20626'
        + '5696e67206f722c207468726f75676820696e616374696f6e2c20616c6c6f77206120687'
        + '56d616e206265696e6720746f20636f6d6520746f206861726d2e OP_CAT '
        // require(tx.outputs[0].value == 0)
        + 'OP_0 OP_OUTPUTVALUE OP_0 OP_NUMEQUALVERIFY '
        // require(tx.outputs[0].lockingBytecode == announcement)
        + 'OP_0 OP_OUTPUTBYTECODE OP_EQUALVERIFY '
        // int minerFee = 1000
        + 'e803 '
        // int changeAmount = tx.inputs[this.activeInputIndex].value - minerFee
        + 'OP_INPUTINDEX OP_UTXOVALUE OP_OVER OP_SUB '
        // if (changeAmount >= minerFee)
        + 'OP_DUP OP_ROT OP_GREATERTHANOREQUAL OP_IF '
        // require(
        //  tx.outputs[1].lockingBytecode == tx.inputs[this.activeInputIndex].lockingBytecode
        // )
        + 'OP_1 OP_OUTPUTBYTECODE OP_INPUTINDEX OP_UTXOBYTECODE OP_EQUALVERIFY '
        // require(tx.outputs[1].value == changeAmount) }
        + 'OP_1 OP_OUTPUTVALUE OP_OVER OP_NUMEQUALVERIFY OP_ENDIF '
        // Stack clean-up
        + 'OP_DROP OP_1',
      debug: {
        bytecode: 'c3519d016a03026d027e4c644c624120636f6e7472616374206d6179206e6f7420696e6a75726520612068756d616e206265696e67206f722c207468726f75676820696e616374696f6e2c20616c6c6f7720612068756d616e206265696e6720746f20636f6d6520746f206861726d2e7e00cc009d00cd8802e803c0c67894767ba26351cdc0c78851cc789d687551',
        logs: [],
        requires: [
          { ip: 2, line: 11 },
          { ip: 11, line: 20 },
          { ip: 14, line: 21 },
          { ip: 28, line: 28 },
          { ip: 32, line: 29 },
        ],
        sourceMap: '11:16:11:32;:36::37;:8::39:1;14:29:17:10:0;15:12:15:18;::::1;16::16:119:0;::::1;20:27:20:28:0;:16::35:1;:39::40:0;:8::42:1;21:27:21:28:0;:16::45:1;:8::63;25:23:25:27:0;26:37:26:58;:27::65:1;:68::76:0;:27:::1;27:12:27:24:0;:28::36;:12:::1;:38:30:9:0;28:31:28:32;:20::49:1;:63::84:0;:53::101:1;:12::103;29:31:29:32:0;:20::39:1;:43::55:0;:12::57:1;27:38:30:9;8:24:31:5;',
      },
      fingerprint: '3ef4faf2291a34769ddf13d0eea11fe97c62afed99513d2f724ff42042bb97f4',
    },
  },
];
