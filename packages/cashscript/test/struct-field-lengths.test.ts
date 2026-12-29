import { compileString } from 'cashc';
import { Contract, MockNetworkProvider, randomUtxo, TransactionBuilder } from '../src/index.js';

// Every field is read separately, so that fields before, across and after byte 16 are covered
const FIELDS = [
  { name: 'a', type: 'bytes1', value: '01' },
  { name: 'b', type: 'bytes8', value: '02'.repeat(8) },
  { name: 'c', type: 'bytes7', value: '03'.repeat(7) },
  { name: 'd', type: 'bytes4', value: '04'.repeat(4) },
  { name: 'e', type: 'bytes20', value: '05'.repeat(20) },
  { name: 'f', type: 'bytes2', value: '0607' },
  { name: 'g', type: 'bytes3', value: '080808' },
];
const STATE = FIELDS.map((field) => field.value).join('');

const structDefinition = `struct State { ${FIELDS.map(({ name, type }) => `${type} ${name};`).join(' ')} }`;

const readField = (field: string, value: string, state: string): (() => unknown) => {
  const artifact = compileString(`
    ${structDefinition}
    contract Test() {
      function spend(bytes state) { require(State.unsafe(state).${field} == 0x${value}); }
    }`);
  const provider = new MockNetworkProvider();
  const contract = new Contract(artifact, [], { provider });
  const utxo = provider.addUtxo(contract.address, randomUtxo({ satoshis: 10_000n }));

  return () =>
    new TransactionBuilder({ provider })
      .addInput(utxo, contract.unlock.spend(`0x${state}`))
      .addOutput({ to: contract.address, amount: 1000n })
      .debug();
};

describe('reading struct fields without a length check', () => {
  it.each(FIELDS)('reads field $name from the right position', ({ name, value }) => {
    expect(readField(name, value, STATE)).not.toThrow();
    expect(readField(name, value.replace(/.$/, 'f'), STATE)).toThrow();
  });

  it.each(FIELDS)('fails when the state ends before the end of field $name', ({ name, value }) => {
    const end = STATE.indexOf(value) + value.length;
    expect(readField(name, value, STATE.slice(0, end - 2))).toThrow();
    expect(readField(name, value, '')).toThrow();
  });
});
