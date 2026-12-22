import { compileString } from '../../src/index.js';

const EVERY_EXPRESSION_SOURCE = `
function add(int a, int b) returns (int) {
  return a + b;
}

function sliceInFunction(bytes b, int v) returns (bytes) {
  return b.slice(v, v + 1);
}

contract EveryExpression() {
  function slice(bytes b, int v) {
    require(b.slice(v, v + 1) == 0x11);
  }

  function sliceAfterReassignment(bytes b, int v) {
    v = v + 1;
    require(b.slice(v, v + 1) == 0x11);
  }

  function binaryOp(int v) {
    require(v - (v + 1) == -1);
  }

  function split(bytes b, int v) {
    require(b.split(v)[0].split(v)[1] == 0x);
  }

  function builtinFunctionCall(int v) {
    require(within(v, v - 1, v + 1));
  }

  function userFunctionCall(bytes b, int v) {
    require(add(v, v + 1) == 3);
    require(sliceInFunction(b, v) == 0x11);
  }

  function multiSig(sig s, pubkey pk) {
    require(checkMultiSig([s, s], [pk, pk]));
  }

  function instantiation(bytes b, bytes20 pkh) {
    require(new LockingBytecodeNullData([b, pkh, b + pkh]) == new LockingBytecodeP2PKH(pkh) + b);
  }

  function tupleAssignment(bytes b, int v) {
    bytes x, bytes y = b.split(v + v);
    (x, y) = y.split(v);
    require(x + y == b);
  }
}
`;

describe('Final use of variables', () => {
  it('should not roll a variable before its final read across expression types', () => {
    expect(() => compileString(EVERY_EXPRESSION_SOURCE, { warningListener: () => {} })).not.toThrow();
  });
});
