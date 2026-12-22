import { compileFile, compileString } from 'cashc/dist/internal.js';

const CONTRACT_TEST_FUNCTION_DEBUGGING = `
function checkValue(int value) {
  console.log("checking", value);
  require(value > 0, "value must be positive");
}

contract Test() {
  function spend(int x) {
    checkValue(x);
    require(x < 100, "x must be small");
  }
}
`;

const CONTRACT_TEST_FUNCTION_INTERMEDIATE_RESULTS = `
function hashTwice(pubkey pk) returns (bytes32) {
  bytes32 singleHash = sha256(pk);
  console.log(singleHash);
  bytes32 doubleHash = sha256(singleHash);
  return doubleHash;
}

contract Test(pubkey owner) {
  function spend() {
    require(hashTwice(owner).length == 32, "should be 32 bytes");
  }
}
`;

// Nested function calls, so a require failing in the innermost function produces a call stack
// through the intermediate function into the contract. The Defined variant exercises the same
// stack through the VM's control stack instead of through inline ranges.
const CONTRACT_TEST_NESTED_FUNCTIONS = `
function assertPositive(int value) {
  require(value > 0, "value must be positive");
}

function validate(int amount) {
  assertPositive(amount);
  require(amount < 1000, "amount too large");
}

contract Test() {
  function spend(int x) {
    validate(x);
    require(x < 100);
  }
}
`;

// The same nested-call shape as CONTRACT_TEST_NESTED_FUNCTIONS, but with the functions imported
// from another file, so the call stack attributes its hops to the imported file.
const NESTED_HELPERS_SOURCE = `
function assertPositive(int value) {
  require(value > 0, "value must be positive");
}

function validate(int amount) {
  assertPositive(amount);
  require(amount < 1000, "amount too large");
}
`;

const CONTRACT_TEST_NESTED_IMPORTED_FUNCTIONS = `
import "./nested_helpers.cash";

contract Test() {
  function spend(int x) {
    validate(x);
    require(x < 100);
  }
}
`;

// The inlined wrapper invokes the defined bigCheck, where the require fails — the smallest shape
// where an inline range and the VM's control stack combine in one call stack.
const CONTRACT_TEST_INLINED_CALLING_DEFINED = `
function bigCheck(int v) returns (int) {
  require(v > 0, "v must be positive");
  return (v * 7 + 3) * (v + 11) - 5;
}

function wrapper(int v) returns (int) {
  return bigCheck(v) + bigCheck(v + 1);
}

contract Test() {
  function spend(int x) {
    require(wrapper(x) > 0, "sum must be positive");
  }
}
`;

// Alternates between shared and inlined callables: spend invokes the defined outerHelper, which
// contains the inlined middle, which invokes the defined deepHelper, which contains the inlined
// innerCheck where the require fails.
const CONTRACT_TEST_MIXED_NESTED_FUNCTIONS = `
function innerCheck(int v) {
  require(v > 0, "v must be positive");
}

function deepHelper(int v) returns (int) {
  innerCheck(v);
  return (v * 7 + 3) * (v + 11) - 5;
}

function middle(int v) returns (int) {
  return deepHelper(v) + deepHelper(v + 1);
}

function outerHelper(int v) returns (int) {
  return middle(v) * 2;
}

contract Test() {
  function spend(int x) {
    require(outerHelper(x) + outerHelper(x + 1) > 0, "sum must be positive");
  }
}
`;

// The require statement inside the (inlined) function spans multiple lines, so its statement can
// only be extracted through the function frame's source map rather than a single source line.
const CONTRACT_TEST_MULTILINE_FUNCTION_REQUIRE = `
function checkRange(int value) {
  require(
    value > 0,
    "value must be positive"
  );
}

contract Test() {
  function spend(int x) {
    checkRange(x);
    require(x < 100);
  }
}
`;

// Multi-value return destructuring: the requires only pass when the first declared return value
// binds to the first target (quotient) and the last to the last (remainder), pinning the runtime
// value ordering of the calling convention.
const CONTRACT_TEST_MULTI_RETURN = `
function divmod(int a, int b) returns (int, int) {
  return a / b, a % b;
}

contract Test() {
  function spend(int x) {
    int q, int r = divmod(x, 3);
    require(q == 4, "quotient should be 4");
    require(r == 1, "remainder should be 1");
  }
}
`;

const CONTRACT_TEST_REQUIRES = `
contract Test() {
  function test_logs() {
    console.log("Hello World");
    require(1 == 2);
  }

  function test_no_logs() {
    require(1 == 2);
  }

  function test_require() {
    require(1 == 2, "1 should equal 2");
  }

  function test_require_no_failure() {
    require(1 == 1, "1 should equal 1");
  }

  function test_multiple_require_statements() {
    require(1 == 2, "1 should equal 2");
    require(1 == 1, "1 should equal 1");
  }

  function test_multiple_require_statements_final_fails() {
    require(1 == 1, "1 should equal 1");
    require(1 == 2, "1 should equal 2");
  }

  function test_multiple_require_statements_no_message_final() {
    require(1 == 1, "1 should equal 1");
    require(1 == 2);
  }

  function test_timeops_as_final_require() {
    require(1 == 1, "1 should equal 1");
    require(tx.time >= 100000000, "time should be HUGE");
  }

  function test_final_require_in_if_statement(int switch) {
    if (switch == 1) {
      int a = 2;
      require(1 == a, "1 should equal 2");
    } else if (switch == 2) {
      int b = 3;
      require(1 == b, "1 should equal 3");
    } else {
      int c = 4;
      require(switch == c, "switch should equal 4");
    }
  }

  function test_final_require_in_if_statement_with_deep_reassignment() {
    int a = 0;
    int b = 1;
    int c = 2;
    int d = 3;
    int e = 4;
    if (a == 0) {
      a =
        10 + 10;
      require(a + b + c + d + e == 10, "sum should equal 10");
    }
  }

  function test_invalid_split_range() {
    bytes test = 0x1234;
    bytes test2 = test.split(4)[0];
    require(test2 == 0x1234);
  }

  function test_invalid_input_index() {
    require(tx.inputs[5].value == 1000);
  }

  function test_fail_checksig(sig s, pubkey pk) {
    require(checkSig(s, pk), "Signatures do not match");
    require(1 == 2, "1 should equal 2");
  }

  function test_fail_checksig_final_verify(sig s, pubkey pk) {
    require(checkSig(s, pk), "Signatures do not match");
  }

  function test_fail_checkdatasig(datasig s, bytes message, pubkey pk) {
    require(checkDataSig(s, message, pk), "Data Signatures do not match");
  }

  function test_fail_checkmultisig(sig s1, pubkey pk1, sig s2, pubkey pk2) {
    require(checkMultiSig([s1, s2], [pk1, pk2]), "Multi Signatures do not match");
  }
}
`;

const CONTRACT_TEST_REQUIRE_INSIDE_LOOP = `
contract Test() {
  function test_require_inside_loop() {
    int i = 0;
    do {
      i = i + 1;
      require(i < 6, 'i should be less than 6');
    } while (i < 10);
  }

  function test_require_inside_while_loop() {
    int i = 0;

    while (i < 10) {
      i = i + 1;
      require(i < 6, 'while i should be less than 6');
    }

    require(i == 10);
  }

  function test_require_inside_for_loop() {
    int i = 0;

    for (i = 0; i < 4; i = i + 1) {
      require(i < 2, 'for i should be less than 2');
    }

    require(i == 4);
  }

  function test_require_inside_loop_complex() {
    int i = 0;

    do {
      int j = 0;

      while (j < 3) {
        j = j + 1;
        int k = i + j;
        require(k < 2, 'k should be less than 2');
      }

      i = i + 1;
    } while (i < 3);

    require(i == 3);
  }
}
`;

const CONTRACT_TEST_REQUIRE_SINGLE_FUNCTION = `
contract Test() {
  function test_require_single_function() {
    require(tx.outputs.length == 1, "should have 1 output");
  }
}`;

const CONTRACT_TEST_FINAL_REQUIRE_VARIABLE = `
contract Test() {
  function test_final_require_variable(int x) {
    bool isLarge = x > 5;
    require(isLarge);
  }
}
`;

const CONTRACT_TEST_MULTILINE_REQUIRES = `
contract Test() {
  // We test this because the cleanup looks different and the final OP_VERIFY isn't removed for these kinds of functions
  function test_fail_large_cleanup() {
    int a = 1;
    int b = 2;
    int c = 3;
    int d = 4;
    int e = 5;
    int f = 6;
    int g = 7;
    int h = 8;

    // Use all variables inside this if-statement so they do not get OP_ROLL'ed
    if (
    1
      == 2
    ) {
      require(a + b + c + d + e + f + g + h == 1, "sum should equal 36");
    }

    require(1 == 2, "1 should equal 2");
  }

  function test_fail_multiline_require() {
    require(
      1 == 2,
      "1 should equal 2"
    );

    require(1 == 1);
  }

  function test_fail_multiline_final_require() {
    require(
      1 == 2,
      "1 should equal 2"
    );
  }

  function test_multiline_non_require_error() {
    int x =
      tx.outputs[
        5
      ].value +
      tx.inputs[5].value;
    require(x == 1000);
  }

  function test_multiline_require_with_unary_op() {
    require(
      !(
        0x000000
        .reverse()
        .length
        !=
        -(
          30
            +
          15
        )
      )
    );

    require(1 == 1);
  }

  function test_multiline_require_with_instantiation() {
    require(
      new LockingBytecodeP2PKH(
        hash160(0x000000)
      )
        ==
      new LockingBytecodeNullData([
        0x00,
        bytes("hello world")
      ])
    );

    require(1 == 1);
  }
}
`;

const CONTRACT_TEST_ZERO_HANDLING = `
contract Test(int a) {
  function test_zero_handling(int b) {
    require(a == 0, "a should be 0");
    require(b == 0, "b should be 0");
    require(a == b, "a should equal b");
  }
}
`;

const CONTRACT_TEST_LOGS = `
contract Test(pubkey owner) {
  function transfer(sig ownerSig, int num) {
    console.log('Hello First Function');
    require(checkSig(ownerSig, owner));

    bytes2 beef = 0xbeef;
    require(beef != 0xfeed);

    console.log(ownerSig, owner, num, beef, 1, "test", true);

    require(num == 1000);
  }

  function secondFunction() {
    console.log("Hello Second Function");
    require(1 == 1);
  }

  function functionWithIfStatement(int a) {
    int b = 0;

    if (a == 1) {
      console.log("a is 1");
      b = a;
    } else {
      console.log("a is not 1");
      b = 2;
    }

    console.log('a equals', a);
    console.log('b equals', b);

    require(1 == 1);
  }

  function noLogs() {
    require(1 == 1);
  }

  function test_log_intermediate_result() {
    bytes32 singleHash = sha256(owner);
    console.log(singleHash);

    bytes32 doubleHash = sha256(singleHash);

    require(doubleHash.length == 32, "doubleHash should be 32 bytes");
  }

  function test_log_inside_notif_statement(bool isLastScriptHash) {
    int inputValue = tx.inputs[this.activeInputIndex].value;
    console.log('before:', inputValue);
    if (!isLastScriptHash) {
      console.log('after:', inputValue);
      require(tx.outputs[this.activeInputIndex].value == inputValue - 1000);
    }
  }

  function test_log_reassigned_after_final_use(int a) {
    int v = a;
    v = v + 1;
    require(v == 2);
    console.log('v:', v);
    require(a == 1);
  }
}
`;

const CONTRACT_TEST_LOG_INSIDE_LOOP = `
contract Test() {
  function test_log_inside_loop() {
    int i = 0;
    do {
      console.log('i:', i);
      i = i + 1;
    } while (i < 10);

    require(i == 10);
  }

  function test_log_inside_while_loop() {
    int i = 0;

    while (i < 3) {
      console.log('while i:', i);
      i = i + 1;
    }

    require(i == 3);
  }

  function test_log_inside_for_loop() {
    int sum = 0;

    for (int i = 0; i < 3; i = i + 1) {
      sum = sum + i;
      console.log('for i:', i, 'sum:', sum);
    }

    require(sum == 3);
  }

  function test_log_inside_loop_complex() {
    int i = 0;

    int l = 5;
    require(l < 10);

    do {
      int j = 0;

      int m = 10;
      require(m < 20);

      while (j < 2) {
        int k = i + j;
        require(k < 100);
        console.log('inner loop', 'i:', i, 'j:', j, 'k:', k, 'l:', l, 'm:', m);
        j = j + 1;
      }

      console.log('outer loop', 'i:', i);

      i = i + 1;
    } while (i < 2);

    require(i == 2);
  }
}
`;

const CONTRACT_TEST_CONSECUTIVE_LOGS = `
contract Test(pubkey owner) {
  function transfer(sig ownerSig, int num) {
    require(checkSig(ownerSig, owner));

    bytes2 beef = 0xbeef;
    require(beef != 0xfeed);

    console.log(ownerSig, owner, num);
    console.log(beef, 1, "test", true);

    require(num == 1000);
  }
}
`;

const CONTRACT_TEST_MULTIPLE_LOGS = `
contract Test(pubkey owner) {
  function transfer(sig ownerSig, int num) {
    require(checkSig(ownerSig, owner));

    console.log(ownerSig, owner, num);

    bytes2 beef = 0xbeef;
    require(beef != 0xfeed);

    console.log(beef, 1, "test", true);

    require(num == 1000);
  }
}
`;

const CONTRACT_TEST_MULTIPLE_CONSTRUCTOR_PARAMETERS = `
contract Test(pubkey owner, int num, int num2, int num3, int num4, int num5) {
  function transfer(sig ownerSig) {
    console.log('Hello First Function');
    require(checkSig(ownerSig, owner));

    bytes2 beef = 0xbeef;
    require(beef != 0xfeed);

    console.log(ownerSig, owner, num, num2, beef, 1, "test", true);

    require(num == 1000);
    require(num2 == 2000);
    require(num3 == 3000);
    require(num4 == 4000);
    require(num5 == 5000);
  }

  function secondFunction() {
    console.log("Hello Second Function");
    require(1 == 1);
  }
}
`;

// The loop spends most of the operation cost budget, and the padding sets how much budget the input gets, so a test can
// move the point where it runs out across the instructions of the require statements after the loop
const CONTRACT_TEST_OPERATION_COST_OVERRUN = `
contract Test() {
  function spend(int rounds, bytes unused padding) {
    bytes32 digest = sha256(0x00);
    for (int i = 0; i < rounds; i = i + 1) {
      digest = sha256(digest);
    }
    require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode, "Output 0 must pay back to the contract");
    require(tx.outputs[0].value >= 1000, "Output 0 must keep 1000 sats");
  }
}
`;

// The loop spends most of the operation cost budget, and the padding sets how much budget the input gets, so a test can
// find the smallest padding that fits. The function body is longer than the budget that one byte of padding adds (800),
// so with one byte less the transaction only fits if the function body is not charged on OP_DEFINE
const CONTRACT_TEST_DEFINE_OPERATION_COST = `
function checkData(bytes data) {
  require(data != 0x${'ab'.repeat(1000)}, "data must differ");
}

contract Test() {
  function spend(bytes data, int rounds, bytes unused padding) {
    checkData(data);
    for (int i = 0; i < rounds; i = i + 1) {
      require(toPaddedBytes(i, 10000).length == 10000, "padded bytes must be 10000 bytes long");
    }
    require(tx.outputs[0].value >= 1000, "Output 0 must keep 1000 sats");
  }
}
`;

// Mutually recursive functions so a control stack overflow happens on an OP_INVOKE where caller != callee.
// Each level adds an OP_INVOKE frame and an OP_IF entry (2 per level), so ping(50) overflows on pong's call to ping.
const CONTRACT_TEST_CONTROL_STACK_OVERFLOW = `
function ping(int n) returns (int) {
  int r = 0;
  if (n > 0) {
    r = n + pong(n - 1);
  }
  return r;
}

function pong(int n) returns (int) {
  int r = 0;
  if (n > 0) {
    r = n + ping(n - 1);
  }
  return r;
}

contract Test() {
  function spend(int a, bytes unused pad) {
    require(ping(a) >= 0);
  }
}
`;

// Final require ends in a call to a non-inlined (OP_DEFINE/OP_INVOKE) function, so executedDebugSteps ends with
// the callee's steps before the root script finishes
const CONTRACT_TEST_FINAL_REQUIRE_DEFINED_FUNCTION = `
function isValid(int x) returns (bool) {
  return x % 2 == 0 && x > 0 && x < 1000;
}

contract Test() {
  function spend(int a, int b) {
    require(isValid(a), "a must be valid");
    require(isValid(b), "b must be valid");
  }
}
`;

// Contracts for testing getVmResourceUsage() on over-budget inputs (op-cost, hashing, sigchecks)
const CONTRACT_TEST_BUDGET_MEASUREMENT = `
contract BudgetMeasurement() {
  function spendCompute(int n, bool pass, bytes unused pad) {
    int x = 3;
    for (int i = 0; i < n; i = i + 1) {
      x = (x * x + 7) % 1000000007;
    }
    require(pass, "pass flag must be true");
    require(x >= 0);
  }

  function spendHashes(int bytesLength, bytes unused pad) {
    bytes data = toPaddedBytes(0, bytesLength);
    bytes32 h = sha256(data);
    require(h.length == 32);
  }
}
`;

// No loops so this contract can also be evaluated on BCH_2023_05 and BCH_2025_05 targets
const CONTRACT_TEST_SIG_CHECK_BUDGET = `
contract SigCheckBudget(pubkey pk) {
  function spend(datasig ds, bytes msg, bytes unused pad) {
    require(checkDataSig(ds, msg, pk));
    require(checkDataSig(ds, msg, pk));
    require(checkDataSig(ds, msg, pk));
    require(checkDataSig(ds, msg, pk));
    require(checkDataSig(ds, msg, pk));
  }
}
`;

export const artifactTestRequires = compileString(CONTRACT_TEST_REQUIRES);
export const artifactTestSingleFunction = compileString(CONTRACT_TEST_REQUIRE_SINGLE_FUNCTION);
export const artifactTestMultilineRequires = compileString(CONTRACT_TEST_MULTILINE_REQUIRES);
export const artifactTestFinalRequireVariable = compileString(CONTRACT_TEST_FINAL_REQUIRE_VARIABLE);
export const artifactTestZeroHandling = compileString(CONTRACT_TEST_ZERO_HANDLING);
export const artifactTestLogs = compileString(CONTRACT_TEST_LOGS);
export const artifactTestConsecutiveLogs = compileString(CONTRACT_TEST_CONSECUTIVE_LOGS);
export const artifactTestMultipleLogs = compileString(CONTRACT_TEST_MULTIPLE_LOGS);
export const artifactTestMultipleConstructorParameters = compileString(CONTRACT_TEST_MULTIPLE_CONSTRUCTOR_PARAMETERS);
export const artifactTestRequireInsideLoop = compileString(CONTRACT_TEST_REQUIRE_INSIDE_LOOP);
export const artifactTestLogInsideLoop = compileString(CONTRACT_TEST_LOG_INSIDE_LOOP);
export const artifactTestFunctionDebugging = compileString(CONTRACT_TEST_FUNCTION_DEBUGGING);
export const artifactTestFunctionIntermediateResults = compileString(CONTRACT_TEST_FUNCTION_INTERMEDIATE_RESULTS);
export const artifactTestMultiReturn = compileString(CONTRACT_TEST_MULTI_RETURN);
export const artifactTestMultilineFunctionRequire = compileString(CONTRACT_TEST_MULTILINE_FUNCTION_REQUIRE);
export const artifactTestNestedFunctions = compileString(CONTRACT_TEST_NESTED_FUNCTIONS);
export const artifactTestNestedFunctionsDefined = compileString(
  CONTRACT_TEST_NESTED_FUNCTIONS,
  { disableInlining: true },
);
export const artifactTestNestedImportedFunctions = compileString(
  CONTRACT_TEST_NESTED_IMPORTED_FUNCTIONS,
  { files: { './nested_helpers.cash': NESTED_HELPERS_SOURCE } },
);
export const artifactTestMixedNestedFunctions = compileString(CONTRACT_TEST_MIXED_NESTED_FUNCTIONS);
export const artifactTestInlinedCallingDefined = compileString(CONTRACT_TEST_INLINED_CALLING_DEFINED);
export const artifactTestOperationCostOverrun = compileString(CONTRACT_TEST_OPERATION_COST_OVERRUN);
export const artifactTestControlStackOverflow = compileString(CONTRACT_TEST_CONTROL_STACK_OVERFLOW);
export const artifactTestFinalRequireDefinedFunction = compileString(CONTRACT_TEST_FINAL_REQUIRE_DEFINED_FUNCTION);
export const artifactTestLogAfterFailure = compileString(`
contract Test() {
  function test_log_after_failed_require(int x) {
    require(x > 5, "x big");
    console.log("after", x);
    require(x < 100, "x small");
  }

  function test_log_after_division_by_zero(int x) {
    int y = 10 / x;
    console.log("after", y);
    require(y > 1, "y big");
  }
}
`);
export const artifactTestOnlyParameterCheck = compileString(`
contract Test() {
  function spend(bool b) {
    require(b);
  }
}
`);
export const artifactTestBudgetMeasurement = compileString(CONTRACT_TEST_BUDGET_MEASUREMENT);
export const artifactTestSigCheckBudget = compileString(CONTRACT_TEST_SIG_CHECK_BUDGET);
export const artifactTestDefineOperationCost = compileString(
  CONTRACT_TEST_DEFINE_OPERATION_COST,
  { disableInlining: true },
);

// Compiled from a file so the imported function (function_helpers.cash) keeps its own source provenance.
export const artifactTestImportedFunctionDebugging = compileFile(new URL('./function_importer.cash', import.meta.url));

// Variants with inlining disabled, so single-use functions stay OP_DEFINE'd and are debugged
// through their own frames (attributing to their own source instead of the call site).
export const artifactTestFunctionDebuggingDefined = compileString(
  CONTRACT_TEST_FUNCTION_DEBUGGING,
  { disableInlining: true },
);
export const artifactTestImportedFunctionDebuggingDefined = compileFile(
  new URL('./function_importer.cash', import.meta.url),
  { disableInlining: true },
);
