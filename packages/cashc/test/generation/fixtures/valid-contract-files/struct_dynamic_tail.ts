import { Fixture } from '../../fixture-utils.js';

export const fixtures: Fixture[] = [
  {
    artifact: {
      contractName: 'StructDynamicTail',
      constructorInputs: [],
      abi: [
        {
          name: 'forward',
          inputs: [
            { name: 'incoming', type: 'bytes', struct: 'Packet' },
            { name: 'nextSeq', type: 'bytes4' },
          ],
        },
      ],
      structs: [
        {
          name: 'Packet',
          fields: [
            { name: 'kind', type: 'bytes1', size: 1, offset: 0 },
            { name: 'sequence', type: 'bytes4', size: 4, offset: 1 },
            { name: 'payload', type: 'bytes', offset: 5 },
          ],
          fixedSize: 5,
          hasDynamicTail: true,
        },
      ],
      bytecode:
        // Implicit parameter type enforcement (nextSeq == 4 bytes, incoming >= 5 bytes)
        'OP_SWAP OP_SIZE OP_4 OP_EQUALVERIFY OP_OVER OP_SIZE OP_NIP OP_5 OP_GREATERTHANOREQUAL OP_VERIFY '
        // require(incoming.kind == 0x01);
        + 'OP_OVER OP_1 OP_SPLIT OP_DROP OP_1 OP_EQUALVERIFY '
        // Packet next = incoming.with({ sequence: nextSeq });
        + 'OP_OVER OP_1 OP_SPLIT OP_DROP OP_SWAP OP_CAT OP_OVER OP_5 OP_SPLIT OP_NIP OP_CAT '
        // require(next.payload == incoming.payload);
        + 'OP_DUP OP_5 OP_SPLIT OP_NIP OP_ROT OP_5 OP_SPLIT OP_NIP OP_EQUALVERIFY '
        // require(tx.outputs[0].nftCommitment == next);
        + 'OP_0 OP_OUTPUTTOKENCOMMITMENT OP_EQUAL',
      fingerprint: '785fbc99859666d8fa5753b1af8b768738b4542836cdac8a21f5af48236b97d5',
      debug: {
        bytecode: '7c82548878827755a26978517f75518878517f757c7e78557f777e76557f777b557f778800d287',
        sourceMap:
          '8:38:8:52;;;;:21::36;::::1;;::::0;::::1;;9:16:9:24:0;:::29;::::1;;:33::37:0;:8::39:1;10:22:10:30:0;:::58;::::1;;:48::55:0;:22::58:1;:::30:0;:::58;::::1;;;11:16:11:20:0;:::28;::::1;;:32::40:0;:::48;::::1;;:8::50;12:27:12:28:0;:16::43:1;:8::53',
        logs: [],
        requires: [
          { ip: 9, line: 8, message: "Struct 'Packet' requires at least 5 bytes" },
          { ip: 15, line: 9 },
          { ip: 35, line: 11 },
          { ip: 39, line: 12 },
        ],
        sourceTags: '0:3:pv',
      },
    },
  },
];
