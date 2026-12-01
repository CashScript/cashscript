export default {
  contractName: 'Example',
  constructorInputs: [],
  abi: [
    {
      name: 'test',
      inputs: [
        { name: 'value', type: 'int' },
      ],
    },
  ],
  bytecode: 'OP_1 OP_NUMEQUAL',
  source: 'contract Example() {\n  function test(int value) {\n    console.log(value, "test");\n    require(value == 1, "Wrong value passed");\n  }\n}\n',
  fingerprint: 'fa9e7ae1cf47ba86e0c490d22034b0f3006b74c4164855e54e1b709313dd3dbe',
  debug: {
    bytecode: '519c',
    sourceMap: '4:21:4:22;:4::46:1',
    logs: [
      {
        ip: 0,
        line: 3,
        data: [
          { stackIndex: 0, type: 'int', ip: 0 },
          'test',
        ],
      },
    ],
    requires: [
      { ip: 2, line: 4, message: 'Wrong value passed' },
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
  updatedAt: '2026-12-01T15:51:17.358Z',
} as const;
