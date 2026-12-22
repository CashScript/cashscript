export default {
  contractName: 'Announcement',
  constructorInputs: [],
  abi: [
    { name: 'announce', inputs: [] },
  ],
  bytecode: 'OP_TXINPUTCOUNT OP_1 OP_NUMEQUALVERIFY 6a 026d02 OP_CAT 4c624120636f6e7472616374206d6179206e6f7420696e6a75726520612068756d616e206265696e67206f722c207468726f75676820696e616374696f6e2c20616c6c6f7720612068756d616e206265696e6720746f20636f6d6520746f206861726d2e OP_CAT OP_0 OP_OUTPUTVALUE OP_0 OP_NUMEQUALVERIFY OP_0 OP_OUTPUTBYTECODE OP_EQUALVERIFY e803 OP_INPUTINDEX OP_UTXOVALUE OP_OVER OP_SUB OP_DUP OP_ROT OP_GREATERTHANOREQUAL OP_IF OP_1 OP_OUTPUTBYTECODE OP_INPUTINDEX OP_UTXOBYTECODE OP_EQUALVERIFY OP_1 OP_OUTPUTVALUE OP_OVER OP_NUMEQUALVERIFY OP_ENDIF OP_DROP OP_1',
  source: 'pragma cashscript >=0.8.0;\n\n/* This is a contract showcasing covenants outside of regular transactional use.\n * It enforces the contract to make an "announcement" on Memo.cash, and send the\n * remainder of contract funds back to the contract.\n */\ncontract Announcement() {\n    function announce() {\n        // Require that there is only a single contract input to prevent\n        // multiple contract UTXOs being spent in a single transaction\n        require(tx.inputs.length == 1);\n\n        // Create the memo.cash announcement output\n        bytes announcement = new LockingBytecodeNullData([\n            0x6d02,\n            bytes(\'A contract may not injure a human being or, through inaction, allow a human being to come to harm.\')\n        ]);\n\n        // Check that the first tx output matches the announcement\n        require(tx.outputs[0].value == 0);\n        require(tx.outputs[0].lockingBytecode == announcement);\n\n        // Calculate leftover money after fee (1000 sats)\n        // Check that the second tx output sends the change back if there\'s enough leftover for another announcement\n        int minerFee = 1000;\n        int changeAmount = tx.inputs[this.activeInputIndex].value - minerFee;\n        if (changeAmount >= minerFee) {\n            require(tx.outputs[1].lockingBytecode == tx.inputs[this.activeInputIndex].lockingBytecode);\n            require(tx.outputs[1].value == changeAmount);\n        }\n    }\n}\n',
  fingerprint: '3ef4faf2291a34769ddf13d0eea11fe97c62afed99513d2f724ff42042bb97f4',
  debug: {
    bytecode: 'c3519d016a03026d027e4c644c624120636f6e7472616374206d6179206e6f7420696e6a75726520612068756d616e206265696e67206f722c207468726f75676820696e616374696f6e2c20616c6c6f7720612068756d616e206265696e6720746f20636f6d6520746f206861726d2e7e00cc009d00cd8802e803c0c67894767ba26351cdc0c78851cc789d687551',
    sourceMap: '11:16:11:32;:36::37;:8::39:1;14:29:17:10:0;15:12:15:18;::::1;16::16:119:0;::::1;20:27:20:28:0;:16::35:1;:39::40:0;:8::42:1;21:27:21:28:0;:16::45:1;:8::63;25:23:25:27:0;26:37:26:58;:27::65:1;:68::76:0;:27:::1;27:12:27:24:0;:28::36;:12:::1;:38:30:9:0;28:31:28:32;:20::49:1;:63::84:0;:53::101:1;:12::103;29:31:29:32:0;:20::39:1;:43::55:0;:12::57:1;27:38:30:9;8:24:31:5;',
    logs: [],
    requires: [
      { ip: 2, line: 11 },
      { ip: 11, line: 20 },
      { ip: 14, line: 21 },
      { ip: 28, line: 28 },
      { ip: 32, line: 29 },
    ],
  },
  compiler: {
    name: 'cashc',
    version: '0.14.0',
    options: {
      enforceFunctionParameterTypes: true,
      enforceLocktimeGuard: true,
    },
  },
  updatedAt: '2026-12-16T07:25:29.756Z',
} as const;
