import { compileString } from 'cashc';

const SAME_NAME_DIFFERENT_PATH = `
contract SameNameDifferentPath(int a) {
  function function_1(int b) {
    if (a == 0) {
      console.log("a is 0");
      require(b == 0, "b should be 0");
    } else {
      console.log("a is not 0");
      require(b != 0, "b should not be 0");
    }
  }
}
`;

const NAME_COLLISION = `
contract NameCollision(int a) {
  function name_collision(int b) {
    require(a == 0, "a should be 0");
    require(b == 0, "b should be 0");
  }
}
`;

const CONTRACT_NAME_COLLISION = `
contract NameCollision(int a) {
  function name_collision(int b) {
    require(b == 1, "b should be 1");
    require(a == 1, "a should be 1");
  }
}
`;

const FUNCTION_NAME_COLLISION = `
contract FunctionNameCollision(int a) {
  function name_collision(int b) {
    require(b == 1, "b should be 1");
    require(a == 1, "a should be 1");
  }
}
`;

const PREFIX_NAME_SHORT = `
contract Foo() {
  function spend(int x) {
    require(x > 0, "x must be positive");
    require(x < 10, "x must be below ten");
    require(x == 1, "x must be one");
  }
}
`;

const PREFIX_NAME_LONG = `
contract FooBar() {
  function spend(int y) {
    require(y > 0, "y must be positive");
    require(y == 2, "y must be two");
  }
}
`;

export const ARTIFACT_SAME_NAME_DIFFERENT_PATH = compileString(SAME_NAME_DIFFERENT_PATH);
export const ARTIFACT_NAME_COLLISION = compileString(NAME_COLLISION);
export const ARTIFACT_CONTRACT_NAME_COLLISION = compileString(CONTRACT_NAME_COLLISION);
export const ARTIFACT_FUNCTION_NAME_COLLISION = compileString(FUNCTION_NAME_COLLISION);
export const ARTIFACT_PREFIX_NAME_SHORT = compileString(PREFIX_NAME_SHORT);
export const ARTIFACT_PREFIX_NAME_LONG = compileString(PREFIX_NAME_LONG);
