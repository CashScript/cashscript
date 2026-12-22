import {
  BuiltTransaction,
  Contract,
  FailedRequireError,
  FailedTransactionEvaluationError,
  MockNetworkProvider,
  SignatureAlgorithm,
  SignatureTemplate,
  TransactionBuilder,
  UnlockerLockingBytecodeMismatchError,
  VmTarget,
} from '../src/index.js';
import { getLockScriptName } from '../src/libauth-template/utils.js';
import { DEFAULT_VM_TARGET } from '../src/libauth-template/virtual-machine.js';
import { aliceAddress, alicePriv, alicePub, bobPriv, bobPub } from './fixture/vars.js';
import { randomUtxo } from '../src/utils.js';
import {
  AuthenticationErrorBch2025Additions,
  AuthenticationErrorCommon,
  binToHex,
  hexToBin,
  OpcodesBch,
  secp256k1,
} from '@bitauth/libauth';
import {
  artifactTestMultipleConstructorParameters,
  artifactTestLogs,
  artifactTestOperationCostOverrun,
  artifactTestControlStackOverflow,
  artifactTestFinalRequireDefinedFunction,
  artifactTestLogAfterFailure,
  artifactTestOnlyParameterCheck,
  artifactTestBudgetMeasurement,
  artifactTestSigCheckBudget,
  artifactTestDefineOperationCost,
  artifactTestConsecutiveLogs,
  artifactTestMultipleLogs,
  artifactTestRequires,
  artifactTestSingleFunction,
  artifactTestMultilineRequires,
  artifactTestFinalRequireVariable,
  artifactTestZeroHandling,
  artifactTestRequireInsideLoop,
  artifactTestLogInsideLoop,
  artifactTestFunctionDebugging,
  artifactTestFunctionDebuggingDefined,
  artifactTestFunctionIntermediateResults,
  artifactTestImportedFunctionDebugging,
  artifactTestImportedFunctionDebuggingDefined,
  artifactTestMultiReturn,
  artifactTestMultilineFunctionRequire,
  artifactTestNestedFunctions,
  artifactTestNestedFunctionsDefined,
  artifactTestNestedImportedFunctions,
  artifactTestMixedNestedFunctions,
  artifactTestInlinedCallingDefined,
} from './fixture/debugging/debugging_contracts.js';
import { sha256 } from '@cashscript/utils';

describe('Debugging tests', () => {
  describe('console.log statements', () => {
    const provider = new MockNetworkProvider();

    const contractTestLogs = new Contract(artifactTestLogs, [alicePub], { provider });
    const contractUtxo = provider.addUtxo(contractTestLogs.address, randomUtxo());

    const contractTestLogInsideLoop = new Contract(artifactTestLogInsideLoop, [], { provider });
    const contractTestLogInsideLoopUtxo = provider.addUtxo(contractTestLogInsideLoop.address, randomUtxo());

    it('should log correct values', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractUtxo, contractTestLogs.unlock.transfer(new SignatureTemplate(alicePriv), 1000n))
        .addOutput({ to: contractTestLogs.address, amount: 10000n })
        .build();

      // console.log(ownerSig, owner, num, beef, 1, "test", true);
      const expectedLog = new RegExp(
        `^\\[Input #0] Test.cash:10 0x[0-9a-f]{130} 0x${binToHex(alicePub)} 1000 0xbeef 1 test true$`,
      );
      expect(transaction).toLog(expectedLog);
    });

    it('should log when logging happens before a failing require statement', async () => {
      const incorrectNum = 100n;
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractUtxo, contractTestLogs.unlock.transfer(new SignatureTemplate(alicePriv), incorrectNum))
        .addOutput({ to: contractTestLogs.address, amount: 10000n })
        .build();

      // console.log(ownerSig, owner, num, beef, 1, "test", true);
      const expectedLog = new RegExp(
        `^\\[Input #0] Test.cash:10 0x[0-9a-f]{130} 0x${binToHex(alicePub)} 100 0xbeef 1 test true$`,
      );
      expect(transaction).toLog(expectedLog);
    });

    it('should not log when logging happens after a failing require statement', async () => {
      const incorrectPriv = bobPriv;
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractUtxo, contractTestLogs.unlock.transfer(new SignatureTemplate(incorrectPriv), 1000n))
        .addOutput({ to: contractTestLogs.address, amount: 10000n })
        .build();

      const expectedLog = new RegExp(
        `^\\[Input #0] Test.cash:10 0x[0-9a-f]{130} 0x${binToHex(alicePub)} 1000 0xbeef 1 test true$`,
      );
      expect(transaction).not.toLog(expectedLog);
    });

    it('should log the current value of a reassigned variable after its final use', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractUtxo, contractTestLogs.unlock.test_log_reassigned_after_final_use(1n))
        .addOutput({ to: contractTestLogs.address, amount: 10000n })
        .build();

      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:63 v: 2$'));
    });

    it('should only log console.log statements from the called function', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractUtxo, contractTestLogs.unlock.secondFunction())
        .addOutput({ to: contractTestLogs.address, amount: 10000n })
        .build();

      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:16 Hello Second Function$'));
      expect(transaction).not.toLog(/Hello First Function/);
    });

    it('should only log console.log statements from the called function when there are many constructor parameters', async () => {
      const contractTestMultipleConstructorParameters = new Contract(
        artifactTestMultipleConstructorParameters,
        [alicePub, 1000n, 2000n, 3000n, 4000n, 5000n],
        { provider },
      );

      const utxo = provider.addUtxo(contractTestMultipleConstructorParameters.address, randomUtxo());

      const transaction = new TransactionBuilder({ provider })
        .addInput(utxo, contractTestMultipleConstructorParameters.unlock.secondFunction())
        .addOutput({ to: contractTestMultipleConstructorParameters.address, amount: 10000n })
        .build();

      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:20 Hello Second Function$'));
      expect(transaction).not.toLog(/Hello First Function/);
    });

    it('should only log console.log statements from the chosen branch in if-statement', async () => {
      const transaction1 = new TransactionBuilder({ provider })
        .addInput(contractUtxo, contractTestLogs.unlock.functionWithIfStatement(1n))
        .addOutput({ to: contractTestLogs.address, amount: 10000n })
        .build();

      expect(transaction1).toLog(new RegExp('^\\[Input #0] Test.cash:24 a is 1$'));
      expect(transaction1).toLog(new RegExp('^\\[Input #0] Test.cash:31 a equals 1$'));
      expect(transaction1).toLog(new RegExp('^\\[Input #0] Test.cash:32 b equals 1$'));
      expect(transaction1).not.toLog(/a is not 1/);

      const transaction2 = new TransactionBuilder({ provider })
        .addInput(contractUtxo, contractTestLogs.unlock.functionWithIfStatement(2n))
        .addOutput({ to: contractTestLogs.address, amount: 10000n })
        .build();

      expect(transaction2).toLog(new RegExp('^\\[Input #0] Test.cash:27 a is not 1$'));
      expect(transaction2).toLog(new RegExp('^\\[Input #0] Test.cash:31 a equals 2$'));
      expect(transaction2).toLog(new RegExp('^\\[Input #0] Test.cash:32 b equals 2$'));
      expect(transaction2).not.toLog(/a is 1/);
    });

    it('should log multiple consecutive console.log statements on separate lines', async () => {
      const contractTestConsecutiveLogs = new Contract(artifactTestConsecutiveLogs, [alicePub], { provider });
      const utxo = provider.addUtxo(contractTestConsecutiveLogs.address, randomUtxo());

      const incorrectNum = 100n;
      const transaction = new TransactionBuilder({ provider })
        .addInput(utxo, contractTestConsecutiveLogs.unlock.transfer(new SignatureTemplate(alicePriv), incorrectNum))
        .addOutput({ to: contractTestConsecutiveLogs.address, amount: 10000n })
        .build();

      // console.log(ownerSig, owner, num, beef);
      expect(transaction).toLog(new RegExp(`^\\[Input #0] Test.cash:9 0x[0-9a-f]{130} 0x${binToHex(alicePub)} 100$`));
      // console.log(1, "test", true)
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:10 0xbeef 1 test true$'));
    });

    it('should log multiple console.log statements with other statements in between', async () => {
      const contractTestMultipleLogs = new Contract(artifactTestMultipleLogs, [alicePub], { provider });
      const utxo = provider.addUtxo(contractTestMultipleLogs.address, randomUtxo());

      const incorrectNum = 100n;
      const transaction = new TransactionBuilder({ provider })
        .addInput(utxo, contractTestMultipleLogs.unlock.transfer(new SignatureTemplate(alicePriv), incorrectNum))
        .addOutput({ to: contractTestMultipleLogs.address, amount: 10000n })
        .build();

      // console.log(ownerSig, owner, num);
      const expectedFirstLog = new RegExp(`^\\[Input #0] Test.cash:6 0x[0-9a-f]{130} 0x${binToHex(alicePub)} 100$`);
      expect(transaction).toLog(expectedFirstLog);

      const expectedSecondLog = new RegExp('^\\[Input #0] Test.cash:11 0xbeef 1 test true$');
      expect(transaction).toLog(expectedSecondLog);
    });

    // This is an edge case because of optimisation position hint merging
    it('should log the correct variable value inside a notif statement', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractUtxo, contractTestLogs.unlock.test_log_inside_notif_statement(false))
        .addOutput({ to: contractTestLogs.address, amount: contractUtxo.satoshis - 1000n })
        .build();

      expect(transaction).toLog(new RegExp(`^\\[Input #0] Test.cash:52 before: ${contractUtxo.satoshis}$`));
      expect(transaction).toLog(new RegExp(`^\\[Input #0] Test.cash:54 after: ${contractUtxo.satoshis}$`));
    });

    it('should log intermediate results that get optimised out', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractUtxo, contractTestLogs.unlock.test_log_intermediate_result())
        .addOutput({ to: contractTestLogs.address, amount: 10000n })
        .build();

      const expectedHash = binToHex(sha256(alicePub));
      expect(transaction).toLog(new RegExp(`^\\[Input #0] Test.cash:43 0x${expectedHash}$`));
    });

    it.todo('intermediate results that is more complex than the test above');

    it('should log inside a loop', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestLogInsideLoopUtxo, contractTestLogInsideLoop.unlock.test_log_inside_loop())
        .addOutput({ to: contractTestLogInsideLoop.address, amount: 10000n })
        .build();

      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:6 i: 0$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:6 i: 1$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:6 i: 2$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:6 i: 3$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:6 i: 4$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:6 i: 5$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:6 i: 6$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:6 i: 7$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:6 i: 8$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:6 i: 9$'));
    });

    it('should log inside a complex nested loop', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestLogInsideLoopUtxo, contractTestLogInsideLoop.unlock.test_log_inside_loop_complex())
        .addOutput({ to: contractTestLogInsideLoop.address, amount: 10000n })
        .build();

      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:50 inner loop i: 0 j: 0 k: 0 l: 5 m: 10$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:50 inner loop i: 0 j: 1 k: 1 l: 5 m: 10$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:54 outer loop i: 0$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:50 inner loop i: 1 j: 0 k: 1 l: 5 m: 10$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:50 inner loop i: 1 j: 1 k: 2 l: 5 m: 10$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:54 outer loop i: 1$'));
    });

    it('should log inside a while loop with correct source lines after lowering', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestLogInsideLoopUtxo, contractTestLogInsideLoop.unlock.test_log_inside_while_loop())
        .addOutput({ to: contractTestLogInsideLoop.address, amount: 10000n })
        .build();

      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:17 while i: 0$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:17 while i: 1$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:17 while i: 2$'));
    });

    it('should log inside a for loop with correct source lines after lowering', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestLogInsideLoopUtxo, contractTestLogInsideLoop.unlock.test_log_inside_for_loop())
        .addOutput({ to: contractTestLogInsideLoop.address, amount: 10000n })
        .build();

      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:29 for i: 0 sum: 0$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:29 for i: 1 sum: 1$'));
      expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:29 for i: 2 sum: 3$'));
    });

    it('should not log console.log statements after a failing require statement', async () => {
      const contract = new Contract(artifactTestLogAfterFailure, [], { provider });
      const utxo = provider.addUtxo(contract.address, randomUtxo());

      const transaction = new TransactionBuilder({ provider })
        .addInput(utxo, contract.unlock.test_log_after_failed_require(1n))
        .addOutput({ to: contract.address, amount: 10000n })
        .build();

      expect(transaction).not.toLog();
      expect(transaction).toFailRequireWith('Failing statement: require(x > 5, "x big")');
    });

    it('should not log console.log statements after a division by zero', async () => {
      const contract = new Contract(artifactTestLogAfterFailure, [], { provider });
      const utxo = provider.addUtxo(contract.address, randomUtxo());

      const transaction = new TransactionBuilder({ provider })
        .addInput(utxo, contract.unlock.test_log_after_division_by_zero(0n))
        .addOutput({ to: contract.address, amount: 10000n })
        .build();

      expect(transaction).not.toLog();
      expect(() => transaction.debug()).toThrow(
        expect.objectContaining({
          libauthErrorMessage: expect.stringContaining(AuthenticationErrorCommon.divisionByZero),
        }),
      );
    });

    it('should log a console.log statement at the final instruction pointer only once', () => {
      // Libauth's vm.debug() appends the final state a second time at the end of the trace
      const artifact = {
        ...artifactTestOnlyParameterCheck,
        debug: {
          ...artifactTestOnlyParameterCheck.debug!,
          logs: [{ ip: 1, line: 4, data: ['done'] }],
        },
      };
      const contract = new Contract(artifact, [], { provider });
      const utxo = provider.addUtxo(contract.address, randomUtxo());

      const transaction = new TransactionBuilder({ provider })
        .addInput(utxo, contract.unlock.spend(true))
        .addOutput({ to: contract.address, amount: 10000n })
        .build();

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        transaction.debug();
        expect(logSpy).toHaveBeenCalledTimes(1);
        expect(logSpy).toHaveBeenCalledWith('[Input #0] Test.cash:4 done');
      } finally {
        logSpy.mockRestore();
      }
    });

    it.todo('should log intermediate results that get optimised out inside a loop');
  });

  describe('require statements', () => {
    const provider = new MockNetworkProvider();
    const contractTestRequires = new Contract(artifactTestRequires, [], { provider });
    const contractTestRequiresUtxo = provider.addUtxo(contractTestRequires.address, randomUtxo());

    const contractTestMultiLineRequires = new Contract(artifactTestMultilineRequires, [], { provider });
    const contractTestMultiLineRequiresUtxo = provider.addUtxo(contractTestMultiLineRequires.address, randomUtxo());

    const contractTestRequireInsideLoop = new Contract(artifactTestRequireInsideLoop, [], { provider });
    const contractTestRequireInsideLoopUtxo = provider.addUtxo(contractTestRequireInsideLoop.address, randomUtxo());

    // test_require
    it('should fail with error message when require statement fails in a multi-function contract', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_require())
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(transaction).toFailRequireWith(
        'Test.cash:13 Require statement failed at input 0 in contract Test.cash at line 13 with the following message: 1 should equal 2.',
      );
      expect(transaction).toFailRequireWith('Failing statement: require(1 == 2, "1 should equal 2")');
    });

    // test_require_single_function
    it('should fail with error message when require statement fails in single function', async () => {
      const contractSingleFunction = new Contract(artifactTestSingleFunction, [], { provider });
      const contractSingleFunctionUtxo = provider.addUtxo(contractSingleFunction.address, randomUtxo());

      const transaction = new TransactionBuilder({ provider })
        .addInput(contractSingleFunctionUtxo, contractSingleFunction.unlock.test_require_single_function())
        .addOutput({ to: contractSingleFunction.address, amount: 1000n })
        .addOutput({ to: contractSingleFunction.address, amount: 1000n })
        .build();

      expect(transaction).toFailRequireWith(
        'Test.cash:4 Require statement failed at input 0 in contract Test.cash at line 4 with the following message: should have 1 output.',
      );
      expect(transaction).toFailRequireWith('Failing statement: require(tx.outputs.length == 1, "should have 1 output")');
    });

    // test_final_require_variable
    it('should fail at the require statement when a final require only checks a variable', async () => {
      // The require's own opcodes are optimised away, since the variable is already on top of the stack
      const contractFinalRequireVariable = new Contract(artifactTestFinalRequireVariable, [], { provider });
      const contractFinalRequireVariableUtxo = provider.addUtxo(contractFinalRequireVariable.address, randomUtxo());

      const transaction = new TransactionBuilder({ provider })
        .addInput(contractFinalRequireVariableUtxo, contractFinalRequireVariable.unlock.test_final_require_variable(1n))
        .addOutput({ to: contractFinalRequireVariable.address, amount: 1000n })
        .build();

      expect(transaction).toFailRequireWith(
        'Test.cash:5 Require statement failed at input 0 in contract Test.cash at line 5.',
      );
      expect(transaction).toFailRequireWith('Failing statement: require(isLarge)');
    });

    // test_multiple_require_statements
    it('it should only fail with correct error message when there are multiple require statements', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_multiple_require_statements())
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(transaction).toFailRequireWith(
        'Test.cash:21 Require statement failed at input 0 in contract Test.cash at line 21 with the following message: 1 should equal 2.',
      );
      expect(transaction).toFailRequireWith('Failing statement: require(1 == 2, "1 should equal 2")');
      expect(transaction).not.toFailRequireWith(/1 should equal 1/);
    });

    // test_multiple_require_statements_final_fails
    it('it should only fail with correct error message when there are multiple require statements where the final statement fails', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_multiple_require_statements_final_fails())
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(transaction).toFailRequireWith(
        'Test.cash:27 Require statement failed at input 0 in contract Test.cash at line 27 with the following message: 1 should equal 2.',
      );
      expect(transaction).toFailRequireWith('Failing statement: require(1 == 2, "1 should equal 2")');
      expect(transaction).not.toFailRequireWith(/1 should equal 1/);
    });

    it('should not fail if no require statements fail', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_require_no_failure())
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(transaction).not.toFailRequire();
    });

    // test_multiple_require_statements_no_message_final
    it('should fail without custom message if the final require statement does not have a message', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_multiple_require_statements_no_message_final())
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(transaction).toFailRequireWith(
        'Test.cash:32 Require statement failed at input 0 in contract Test.cash at line 32.',
      );
      expect(transaction).toFailRequireWith('Failing statement: require(1 == 2)');
      expect(transaction).not.toFailRequireWith(/1 should equal 1/);
    });

    // test_timeops_as_final_require
    it('should fail with correct error message for the final TimeOp require statement', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_timeops_as_final_require())
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(transaction).toFailRequireWith(
        'Test.cash:37 Require statement failed at input 0 in contract Test.cash at line 37 with the following message: time should be HUGE.',
      );
      expect(transaction).toFailRequireWith('Failing statement: require(tx.time >= 100000000, "time should be HUGE")');
      expect(transaction).not.toFailRequireWith(/1 should equal 1/);
    });

    // test_final_require_in_if_statement
    it('should fail with correct error message for the final require statement in an if statement', async () => {
      const transactionIfBranch = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_final_require_in_if_statement(1n))
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(transactionIfBranch).toFailRequireWith(
        'Test.cash:43 Require statement failed at input 0 in contract Test.cash at line 43 with the following message: 1 should equal 2.',
      );
      expect(transactionIfBranch).toFailRequireWith('Failing statement: require(1 == a, "1 should equal 2")');

      const transactionElseIfBranch = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_final_require_in_if_statement(2n))
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(transactionElseIfBranch).toFailRequireWith(
        'Test.cash:46 Require statement failed at input 0 in contract Test.cash at line 46 with the following message: 1 should equal 3.',
      );
      expect(transactionElseIfBranch).toFailRequireWith('Failing statement: require(1 == b, "1 should equal 3")');

      const transactionElseBranch = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_final_require_in_if_statement(3n))
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(transactionElseBranch).toFailRequireWith(
        'Test.cash:49 Require statement failed at input 0 in contract Test.cash at line 49 with the following message: switch should equal 4.',
      );
      expect(transactionElseBranch).toFailRequireWith('Failing statement: require(switch == c, "switch should equal 4")');
    });

    // test_final_require_in_if_statement_with_deep_reassignment
    it('should fail with correct error message for the final require statement in an if statement with a deep reassignment', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(
          contractTestRequiresUtxo,
          contractTestRequires.unlock.test_final_require_in_if_statement_with_deep_reassignment(),
        )
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(transaction).toFailRequireWith(
        'Test.cash:62 Require statement failed at input 0 in contract Test.cash at line 62 with the following message: sum should equal 10.',
      );
      expect(transaction).toFailRequireWith('Failing statement: require(a + b + c + d + e == 10, "sum should equal 10")');
    });

    // test_fail_checksig
    it('should fail with correct error message when checkSig fails', async () => {
      const checkSigTransaction = new TransactionBuilder({ provider })
        .addInput(
          contractTestRequiresUtxo,
          contractTestRequires.unlock.test_fail_checksig(new SignatureTemplate(alicePriv), bobPub),
        )
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(checkSigTransaction).toFailRequireWith(
        'Test.cash:77 Require statement failed at input 0 in contract Test.cash at line 77 with the following message: Signatures do not match.',
      );
      expect(checkSigTransaction).toFailRequireWith(
        'Failing statement: require(checkSig(s, pk), "Signatures do not match")',
      );

      const checkSigTransactionNullSignature = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_fail_checksig(hexToBin(''), bobPub))
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(checkSigTransactionNullSignature).toFailRequireWith(
        'Test.cash:77 Require statement failed at input 0 in contract Test.cash at line 77 with the following message: Signatures do not match.',
      );
      expect(checkSigTransactionNullSignature).toFailRequireWith(
        'Failing statement: require(checkSig(s, pk), "Signatures do not match")',
      );
    });

    // test_fail_checksig_final_verify
    it('should fail with correct error message when checkSig fails as the final verify', async () => {
      const checkSigTransaction = new TransactionBuilder({ provider })
        .addInput(
          contractTestRequiresUtxo,
          contractTestRequires.unlock.test_fail_checksig_final_verify(new SignatureTemplate(alicePriv), bobPub),
        )
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(checkSigTransaction).toFailRequireWith(
        'Test.cash:82 Require statement failed at input 0 in contract Test.cash at line 82 with the following message: Signatures do not match.',
      );
      expect(checkSigTransaction).toFailRequireWith(
        'Failing statement: require(checkSig(s, pk), "Signatures do not match")',
      );
    });

    // test_fail_checkdatasig
    it('should fail with correct error message when checkDataSig fails', async () => {
      const checkDataSigTransaction = new TransactionBuilder({ provider })
        .addInput(
          contractTestRequiresUtxo,
          contractTestRequires.unlock.test_fail_checkdatasig(
            new SignatureTemplate(alicePriv).generateSignature(hexToBin('0xbeef')).slice(0, -1),
            '0xbeef',
            bobPub,
          ),
        )
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(checkDataSigTransaction).toFailRequireWith(
        'Test.cash:86 Require statement failed at input 0 in contract Test.cash at line 86 with the following message: Data Signatures do not match.',
      );
      expect(checkDataSigTransaction).toFailRequireWith(
        'Failing statement: require(checkDataSig(s, message, pk), "Data Signatures do not match")',
      );

      const checkDataSigTransactionWrongMessage = new TransactionBuilder({ provider })
        .addInput(
          contractTestRequiresUtxo,
          contractTestRequires.unlock.test_fail_checkdatasig(
            new SignatureTemplate(alicePriv).generateSignature(hexToBin('0xc0ffee')).slice(0, -1),
            '0xbeef',
            alicePub,
          ),
        )
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(checkDataSigTransactionWrongMessage).toFailRequireWith(
        'Test.cash:86 Require statement failed at input 0 in contract Test.cash at line 86 with the following message: Data Signatures do not match.',
      );
      expect(checkDataSigTransactionWrongMessage).toFailRequireWith(
        'Failing statement: require(checkDataSig(s, message, pk), "Data Signatures do not match")',
      );
    });

    // test_fail_checkmultisig
    it('should fail with correct error message when checkMultiSig fails', async () => {
      const checkmultiSigTransaction = new TransactionBuilder({ provider })
        .addInput(
          contractTestRequiresUtxo,
          contractTestRequires.unlock.test_fail_checkmultisig(
            new SignatureTemplate(alicePriv, undefined, SignatureAlgorithm.ECDSA),
            bobPub,
            new SignatureTemplate(bobPriv, undefined, SignatureAlgorithm.ECDSA),
            alicePub,
          ),
        )
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(checkmultiSigTransaction).toFailRequireWith(
        'Test.cash:90 Require statement failed at input 0 in contract Test.cash at line 90 with the following message: Multi Signatures do not match.',
      );
      expect(checkmultiSigTransaction).toFailRequireWith(
        'Failing statement: require(checkMultiSig([s1, s2], [pk1, pk2]), "Multi Signatures do not match")',
      );
    });

    // test_fail_large_cleanup
    it('should fail with correct error message when a require statement fails in a function with a large cleanup', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestMultiLineRequiresUtxo, contractTestMultiLineRequires.unlock.test_fail_large_cleanup())
        .addOutput({ to: contractTestMultiLineRequires.address, amount: 1000n })
        .build();

      expect(transaction).toFailRequireWith(
        'Test.cash:22 Require statement failed at input 0 in contract Test.cash at line 22 with the following message: 1 should equal 2.',
      );
      expect(transaction).toFailRequireWith('Failing statement: require(1 == 2, "1 should equal 2")');
    });

    // test_fail_multiline_require
    it('should fail with correct error message and statement when a multiline require statement fails', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestMultiLineRequiresUtxo, contractTestMultiLineRequires.unlock.test_fail_multiline_require())
        .addOutput({ to: contractTestMultiLineRequires.address, amount: 1000n })
        .build();

      expect(transaction).toFailRequireWith(
        'Test.cash:26 Require statement failed at input 0 in contract Test.cash at line 26 with the following message: 1 should equal 2.',
      );
      expect(transaction).toFailRequireWith(`Failing statement: require(
      1 == 2,
      "1 should equal 2"
    );`);
    });

    // test_fail_multiline_final_require
    it('should fail with correct error message and statement when a multiline final require statement fails', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(
          contractTestMultiLineRequiresUtxo,
          contractTestMultiLineRequires.unlock.test_fail_multiline_final_require(),
        )
        .addOutput({ to: contractTestMultiLineRequires.address, amount: 1000n })
        .build();

      expect(transaction).toFailRequireWith(
        'Test.cash:35 Require statement failed at input 0 in contract Test.cash at line 35 with the following message: 1 should equal 2.',
      );
      expect(transaction).toFailRequireWith(`Failing statement: require(
      1 == 2,
      "1 should equal 2"
    );`);
    });

    // test_multiline_require_with_unary_op
    // Note that we add this test, because we changed the LocationHint for all Unary Ops to "END"
    it('should fail with correct error message and statement when a multiline require statement with a unary op fails', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(
          contractTestMultiLineRequiresUtxo,
          contractTestMultiLineRequires.unlock.test_multiline_require_with_unary_op(),
        )
        .addOutput({ to: contractTestMultiLineRequires.address, amount: 1000n })
        .build();

      expect(transaction).toFailRequireWith(
        'Test.cash:51 Require statement failed at input 0 in contract Test.cash at line 51.',
      );
      expect(transaction).toFailRequireWith(`Failing statement: require(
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
    );`);
    });

    // test_multiline_require_with_instantiation
    it('should fail with correct error message and statement when a multiline require statement with an instantiation fails', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(
          contractTestMultiLineRequiresUtxo,
          contractTestMultiLineRequires.unlock.test_multiline_require_with_instantiation(),
        )
        .addOutput({ to: contractTestMultiLineRequires.address, amount: 1000n })
        .build();

      expect(transaction).toFailRequireWith(
        'Test.cash:69 Require statement failed at input 0 in contract Test.cash at line 69.',
      );
      expect(transaction).toFailRequireWith(`Failing statement: require(
      new LockingBytecodeP2PKH(
        hash160(0x000000)
      )
        ==
      new LockingBytecodeNullData([
        0x00,
        bytes(\"hello world\")
      ])
    );`);
    });

    it('should fail a require statement inside a loop', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequireInsideLoopUtxo, contractTestRequireInsideLoop.unlock.test_require_inside_loop())
        .addOutput({ to: contractTestRequireInsideLoop.address, amount: 10000n })
        .build();

      expect(transaction).toFailRequireWith(
        'Test.cash:7 Require statement failed at input 0 in contract Test.cash at line 7 with the following message: i should be less than 6.',
      );
      expect(transaction).toFailRequireWith("Failing statement: require(i < 6, 'i should be less than 6')");
    });

    it('should fail a require statement inside a while loop', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequireInsideLoopUtxo, contractTestRequireInsideLoop.unlock.test_require_inside_while_loop())
        .addOutput({ to: contractTestRequireInsideLoop.address, amount: 10000n })
        .build();

      expect(transaction).toFailRequireWith(
        'Test.cash:16 Require statement failed at input 0 in contract Test.cash at line 16 with the following message: while i should be less than 6.',
      );
      expect(transaction).toFailRequireWith("Failing statement: require(i < 6, 'while i should be less than 6')");
    });

    it('should fail a require statement inside a for loop', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequireInsideLoopUtxo, contractTestRequireInsideLoop.unlock.test_require_inside_for_loop())
        .addOutput({ to: contractTestRequireInsideLoop.address, amount: 10000n })
        .build();

      expect(transaction).toFailRequireWith(
        'Test.cash:26 Require statement failed at input 0 in contract Test.cash at line 26 with the following message: for i should be less than 2.',
      );
      expect(transaction).toFailRequireWith("Failing statement: require(i < 2, 'for i should be less than 2')");
    });

    it('should fail the correct require statement inside complex nested loops', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequireInsideLoopUtxo, contractTestRequireInsideLoop.unlock.test_require_inside_loop_complex())
        .addOutput({ to: contractTestRequireInsideLoop.address, amount: 10000n })
        .build();

      expect(transaction).toFailRequireWith(
        'Test.cash:41 Require statement failed at input 0 in contract Test.cash at line 41 with the following message: k should be less than 2.',
      );
      expect(transaction).toFailRequireWith("Failing statement: require(k < 2, 'k should be less than 2')");
    });
  });

  describe('Non-require error messages', () => {
    const provider = new MockNetworkProvider();

    const contractTestRequires = new Contract(artifactTestRequires, [], { provider });
    const contractTestRequiresUtxo = provider.addUtxo(contractTestRequires.address, randomUtxo());

    const contractTestMultiLineRequires = new Contract(artifactTestMultilineRequires, [], { provider });
    const contractTestMultiLineRequiresUtxo = provider.addUtxo(contractTestMultiLineRequires.address, randomUtxo());

    // test_invalid_split_range
    it('should fail with correct error message when an invalid OP_SPLIT range is used', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_invalid_split_range())
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(() => transaction.debug()).toThrow(
        'Test.cash:68 Error in transaction at input 0 in contract Test.cash at line 68.',
      );
      expect(() => transaction.debug()).toThrow('Failing statement: test.split(4)');
      expect(() => transaction.debug()).toThrow(`Reason: ${AuthenticationErrorCommon.invalidSplitIndex}`);
    });

    // test_invalid_input_index
    it('should fail with correct error message when an invalid input index is used', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_invalid_input_index())
        .addOutput({ to: contractTestRequires.address, amount: 1000n })
        .build();

      expect(() => transaction.debug()).toThrow(
        'Test.cash:73 Error in transaction at input 0 in contract Test.cash at line 73.',
      );
      expect(() => transaction.debug()).toThrow('Failing statement: tx.inputs[5].value');
      expect(() => transaction.debug()).toThrow(`Reason: ${AuthenticationErrorCommon.invalidTransactionUtxoIndex}`);
    });

    // test_multiline_non_require_error
    it('should fail with correct error message and statement when a multiline non-require statement fails', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestMultiLineRequiresUtxo, contractTestMultiLineRequires.unlock.test_multiline_non_require_error())
        .addOutput({ to: contractTestMultiLineRequires.address, amount: 1000n })
        .build();

      expect(() => transaction.debug()).toThrow(
        'Test.cash:43 Error in transaction at input 0 in contract Test.cash at line 43.',
      );
      expect(() => transaction.debug()).toThrow(`Failing statement: tx.outputs[
        5
      ].value`);
      expect(() => transaction.debug()).toThrow(`Reason: ${AuthenticationErrorCommon.invalidTransactionOutputIndex}`);
    });

    // An operation cost overrun can stop evaluation on any instruction: the one a require statement ends in, or one in a
    // skipped branch, which still costs operations
    it('should report an operation cost overrun as such, not as a failed require statement', async () => {
      const contract = new Contract(artifactTestOperationCostOverrun, [], { provider });
      const requireIps = artifactTestOperationCostOverrun.debug!.requires.map((statement) => statement.ip);
      let overrunsOnRequires = 0;

      // The rounds spend most of the budget and the padding sets how large it is, so scanning both moves the point where
      // it runs out across the instructions of the loop and of the require statements after it
      for (let rounds = 37n; rounds <= 45n; rounds++) {
        for (let padding = 0; ; padding++) {
          const utxo = provider.addUtxo(contract.address, randomUtxo());
          const transaction = new TransactionBuilder({ provider })
            .addInput(utxo, contract.unlock.spend(rounds, new Uint8Array(padding)))
            .addOutput({ to: contract.address, amount: 1000n })
            .build();

          let failure: unknown;
          try {
            transaction.debug();
            break;
          } catch (error) {
            failure = error;
          }

          // The require conditions all hold, so every failure is the overrun
          expect(failure).toBeInstanceOf(FailedTransactionEvaluationError);
          const { libauthErrorMessage, failingInstructionPointer } = failure as FailedTransactionEvaluationError;
          expect(libauthErrorMessage).toContain(AuthenticationErrorBch2025Additions.excessiveOperationCost);
          if (requireIps.includes(failingInstructionPointer)) overrunsOnRequires++;
        }
      }

      // The scan has to hit the case #456 is about: the budget running out on a require statement's own instruction
      expect(overrunsOnRequires).toBeGreaterThan(0);
    });

    it('should report a control stack overflow on the call that caused it', async () => {
      const contract = new Contract(artifactTestControlStackOverflow, [], { provider });
      const utxo = provider.addUtxo(contract.address, randomUtxo({ satoshis: 100_000n }));

      // The unused padding raises the operation cost budget so the control stack limit is reached first
      const transaction = new TransactionBuilder({ provider })
        .addInput(utxo, contract.unlock.spend(50n, new Uint8Array(1000)))
        .addOutput({ to: contract.address, amount: 90_000n })
        .build();

      expect(() => transaction.debug()).toThrow(FailedTransactionEvaluationError);
      expect(() => transaction.debug()).toThrow(
        'Test.cash:13 Error in transaction at input 0 in contract Test, function pong (Test.cash, line 13).',
      );
      expect(() => transaction.debug()).toThrow(`Reason: ${AuthenticationErrorCommon.exceededMaximumControlStackDepth}`);
      expect(() => transaction.debug()).toThrow('Failing statement: ping(n - 1)');
    });
  });

  describe('Template encoding', () => {
    const provider = new MockNetworkProvider();

    // test_zero_handling
    it('should encode a locking and unlocking parameter of value 0 correctly and evaluate the execution', async () => {
      const contract = new Contract(artifactTestZeroHandling, [0n], { provider });
      const contractUtxo = provider.addUtxo(contract.address, randomUtxo());

      const transaction = new TransactionBuilder({ provider })
        .addInput(contractUtxo, contract.unlock.test_zero_handling(0n))
        .addOutput({ to: contract.address, amount: 1000n })
        .build();

      expect(transaction).not.toFailRequire();
    });

    it('should build a template, debug, and send a function that only consists of a parameter type check', async () => {
      const contract = new Contract(artifactTestOnlyParameterCheck, [], { provider });
      const contractUtxo = provider.addUtxo(contract.address, randomUtxo());

      const transaction = new TransactionBuilder({ provider })
        .addInput(contractUtxo, contract.unlock.spend(true))
        .addOutput({ to: contract.address, amount: 1000n })
        .build();

      expect(() => transaction.getLibauthTemplate()).not.toThrow();
      expect(transaction).not.toFailRequire();
      await expect(transaction.send()).resolves.toBeDefined();
    });
  });

  describe('TestExtensions', () => {
    const provider = new MockNetworkProvider();
    const contractTestRequires = new Contract(artifactTestRequires, [], { provider });
    const contractTestRequiresUtxo = provider.addUtxo(contractTestRequires.address, randomUtxo());

    // Note: happy cases are implicitly tested by the "regular" debugging tests, since the use TestExtensions

    it('should fail the TestExtensions test if an incorrect log is expected', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_logs())
        .addOutput({ to: contractTestRequires.address, amount: 10000n })
        .build();

      expect(() => expect(transaction).toLog('^This is definitely not the log$')).toThrow(
        /Expected: .*This is definitely not the log.*\nReceived: (.|\n)*?\[Input #0] Test.cash:4 Hello World/,
      );
    });

    it('should fail the TestExtensions test if a log is logged that is NOT expected', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_logs())
        .addOutput({ to: contractTestRequires.address, amount: 10000n })
        .build();

      expect(() => expect(transaction).not.toLog('^\\[Input #0] Test.cash:4 Hello World$')).toThrow(
        /Expected: not .*\[Input #0] Test.cash:4 Hello World.*\nReceived: (.|\n)*?\[Input #0] Test.cash:4 Hello World/,
      );

      expect(() => expect(transaction).not.toLog()).toThrow(
        /Expected: not .*undefined.*\nReceived: (.|\n)*?\[Input #0] Test.cash:4 Hello World/,
      );
    });

    it('should fail the TestExtensions test if a log is expected where no log is logged', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_no_logs())
        .addOutput({ to: contractTestRequires.address, amount: 10000n })
        .build();

      expect(() => expect(transaction).toLog('Hello World')).toThrow(
        /Expected: .*Hello World.*\nReceived: (.|\n)*?undefined/,
      );
    });

    it('should fail the TestExtensions test if an incorrect require error message is expected', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_require())
        .addOutput({ to: contractTestRequires.address, amount: 10000n })
        .build();

      expect(() => expect(transaction).toFailRequireWith('1 should equal 3')).toThrow(
        /Expected pattern: .*1 should equal 3.*\nReceived string: (.|\n)*?1 should equal 2/,
      );
    });

    it('should fail the TestExtensions test if a require error message is expected where no error is thrown', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_require_no_failure())
        .addOutput({ to: contractTestRequires.address, amount: 10000n })
        .build();

      expect(() => expect(transaction).toFailRequireWith('1 should equal 3')).toThrow(
        /Contract function did not fail a require statement/,
      );
    });

    it('should fail the TestExtensions test if an error is thrown where it is NOT expected', async () => {
      const transaction = new TransactionBuilder({ provider })
        .addInput(contractTestRequiresUtxo, contractTestRequires.unlock.test_require())
        .addOutput({ to: contractTestRequires.address, amount: 10000n })
        .build();

      expect(() => expect(transaction).not.toFailRequireWith('1 should equal 2')).toThrow(
        /Expected pattern: not .*1 should equal 2.*\nReceived string: (.|\n)*?1 should equal 2/,
      );

      expect(() => expect(transaction).not.toFailRequire()).toThrow(
        /Contract function failed a require statement\.*\nReceived string: (.|\n)*?1 should equal 2/,
      );
    });
  });

  describe('P2PKH only transaction', () => {
    it('should succeed when spending from P2PKH inputs with the corresponding unlocker', async () => {
      const provider = new MockNetworkProvider();
      provider.addUtxo(aliceAddress, randomUtxo());
      provider.addUtxo(aliceAddress, randomUtxo());

      const result = new TransactionBuilder({ provider })
        .addInputs(await provider.getUtxos(aliceAddress), new SignatureTemplate(alicePriv).unlockP2PKH())
        .addOutput({ to: aliceAddress, amount: 5000n })
        .build()
        .debug();

      expect(Object.keys(result).length).toBeGreaterThan(0);
    });

    it('should fail when spending from P2PKH inputs with an unlocker for a different public key', async () => {
      const provider = new MockNetworkProvider();
      provider.addUtxo(aliceAddress, randomUtxo());
      provider.addUtxo(aliceAddress, randomUtxo());

      const utxos = await provider.getUtxos(aliceAddress);

      expect(() =>
        new TransactionBuilder({ provider }).addInputs(utxos, new SignatureTemplate(bobPriv).unlockP2PKH()),
      ).toThrow(UnlockerLockingBytecodeMismatchError);
    });
  });

  describe('VmTargets', () => {
    const vmTargets = [
      undefined,
      VmTarget.BCH_2023_05,
      VmTarget.BCH_2025_05,
      VmTarget.BCH_2026_05,
      VmTarget.BCH_SPEC,
    ] as const;

    it.each(vmTargets)('should execute and log correctly with vmTarget %s', async (vmTarget) => {
      const provider = new MockNetworkProvider({ vmTarget });
      const contractTestLogs = new Contract(artifactTestLogs, [alicePub], { provider });
      const contractUtxo = provider.addUtxo(contractTestLogs.address, randomUtxo());

      const transaction = new TransactionBuilder({ provider })
        .addInput(contractUtxo, contractTestLogs.unlock.transfer(new SignatureTemplate(alicePriv), 1000n))
        .addOutput({ to: contractTestLogs.address, amount: 10000n })
        .build();

      expect(transaction.getLibauthTemplate().supported[0]).toBe(vmTarget ?? DEFAULT_VM_TARGET);

      const expectedLog = new RegExp(
        `^\\[Input #0] Test.cash:10 0x[0-9a-f]{130} 0x${binToHex(alicePub)} 1000 0xbeef 1 test true$`,
      );
      expect(transaction).toLog(expectedLog);
    });
  });

  describe('Custom unlockers', () => {
    it('should debug and measure VM resources for transactions with custom unlockers', () => {
      const provider = new MockNetworkProvider();
      const customLockingBytecode = '51'; // OP_1 (anyone-can-spend)
      const customUtxo = provider.addUtxo(customLockingBytecode, randomUtxo());
      const contract = new Contract(artifactTestZeroHandling, [0n], { provider });
      const contractUtxo = provider.addUtxo(contract.address, randomUtxo());

      const customUnlocker = { generateUnlockingBytecode: (): Uint8Array => new Uint8Array() };

      const passingTx = new TransactionBuilder({ provider })
        .addInput(customUtxo, customUnlocker)
        .addInput(contractUtxo, contract.unlock.test_zero_handling(0n))
        .addOutput({ to: aliceAddress, amount: 10000n })
        .build();

      const results = passingTx.debug();
      expect(results).toHaveLength(2);
      expect(passingTx.getVmResourceUsage()).toHaveLength(2);

      const failingTx = new TransactionBuilder({ provider })
        .addInput(customUtxo, customUnlocker)
        .addInput(contractUtxo, contract.unlock.test_zero_handling(1n))
        .addOutput({ to: aliceAddress, amount: 10000n })
        .build();

      expect(failingTx).toFailRequireWith('Require statement failed at input 1');
    });
  });
});

// The operation cost of the first OP_DEFINE that input 0 executes: the base instruction cost plus the function body length
const measureDefineOperationCost = (transaction: BuiltTransaction): number => {
  const [debugSteps] = transaction.debug();
  const defineIndex = debugSteps.findIndex((step) => step.instructions[step.ip]?.opcode === OpcodesBch.OP_DEFINE);
  expect(defineIndex).toBeGreaterThan(-1);

  return debugSteps[defineIndex + 1].metrics.operationCost - debugSteps[defineIndex].metrics.operationCost;
};

describe('VM Resources', () => {
  it('Should output VM resource usage', async () => {
    const provider = new MockNetworkProvider();

    const contractSingleFunction = new Contract({ ...artifactTestSingleFunction, contractName: 'SingleFunction' }, [], {
      provider,
    });
    const contractZeroHandling = new Contract({ ...artifactTestZeroHandling, contractName: 'ZeroHandling' }, [0n], {
      provider,
    });

    provider.addUtxo(contractSingleFunction.address, randomUtxo());
    provider.addUtxo(contractZeroHandling.address, randomUtxo());
    provider.addUtxo(aliceAddress, randomUtxo());

    const tx = new TransactionBuilder({ provider })
      .addInputs(await contractSingleFunction.getUtxos(), contractSingleFunction.unlock.test_require_single_function())
      .addInputs(await contractZeroHandling.getUtxos(), contractZeroHandling.unlock.test_zero_handling(0n))
      .addInput((await provider.getUtxos(aliceAddress))[0], new SignatureTemplate(alicePriv).unlockP2PKH())
      .addOutput({ to: aliceAddress, amount: 1000n })
      .build();

    console.log = vi.fn();
    console.table = vi.fn();

    const vmUsage = tx.getVmResourceUsage();
    expect(console.log).not.toHaveBeenCalled();
    expect(console.table).not.toHaveBeenCalled();

    tx.getVmResourceUsage(true);
    expect(console.log).toHaveBeenCalledWith('VM Resource usage by inputs:');
    expect(console.table).toHaveBeenCalled();

    vi.restoreAllMocks();

    expect(vmUsage[0]?.hashDigestIterations).toBeGreaterThan(0);
    expect(vmUsage[2]?.hashDigestIterations).toBeGreaterThan(0);
  });

  // libauth does not charge the function body on OP_DEFINE (https://github.com/bitauth/libauth/issues/166), the SDK does
  it('should include the function body length in the operation cost of OP_DEFINE', () => {
    const provider = new MockNetworkProvider();
    const contract = new Contract(artifactTestFunctionDebuggingDefined, [], { provider });
    const utxo = provider.addUtxo(contract.address, randomUtxo());
    const [definedFunction] = artifactTestFunctionDebuggingDefined.debug!.functions!;

    const transaction = new TransactionBuilder({ provider })
      .addInput(utxo, contract.unlock.spend(5n))
      .addOutput({ to: contract.address, amount: 10000n })
      .build();

    expect(measureDefineOperationCost(transaction)).toEqual(100 + hexToBin(definedFunction.bytecode).length);
  });

  it('should reject a transaction that only fits the operation cost budget when function bodies are not charged', async () => {
    const provider = new MockNetworkProvider();
    const contract = new Contract(artifactTestDefineOperationCost, [], { provider });
    const [definedFunction] = artifactTestDefineOperationCost.debug!.functions!;
    const functionBodyLength = hexToBin(definedFunction.bytecode).length;

    // 75 rounds go slightly over the budget of an input without padding, which keeps the scan below short
    const buildTransaction = (padding: number): BuiltTransaction =>
      new TransactionBuilder({ provider })
        .addInput(
          provider.addUtxo(contract.address, randomUtxo()),
          contract.unlock.spend(new Uint8Array(1), 75n, new Uint8Array(padding)),
        )
        .addOutput({ to: aliceAddress, amount: 1000n })
        .build();

    const fitsBudget = (padding: number): boolean => {
      try {
        buildTransaction(padding).debug();
        return true;
      } catch (error) {
        expect(error).toBeInstanceOf(FailedTransactionEvaluationError);
        expect((error as FailedTransactionEvaluationError).libauthErrorMessage).toContain(
          AuthenticationErrorBch2025Additions.excessiveOperationCost,
        );
        return false;
      }
    };

    let padding = 0;
    while (padding < 75 && !fitsBudget(padding)) padding++;
    expect(padding).toBeGreaterThan(0);
    expect(padding).toBeLessThan(75);

    // With one byte of padding less, the budget is 800 lower and one byte less is pushed. That is rejected (in the scan
    // above), but it would fit if the function body were not charged, so the function body decides the outcome
    const [usage] = buildTransaction(padding).getVmResourceUsage();
    expect(measureDefineOperationCost(buildTransaction(padding))).toEqual(100 + functionBodyLength);
    expect(usage.operationCost - 1).toBeGreaterThan(usage.maximumOperationCost - 800);
    expect(usage.operationCost - 1 - functionBodyLength).toBeLessThanOrEqual(usage.maximumOperationCost - 800);

    // The MockNetworkProvider validates transactions by itself, and draws the same line
    await expect(provider.sendRawTransaction(buildTransaction(padding).hex)).resolves.toBeDefined();
    await expect(provider.sendRawTransaction(buildTransaction(padding - 1).hex)).rejects.toThrow(
      AuthenticationErrorBch2025Additions.excessiveOperationCost,
    );
  });

  describe('over-budget measurement', () => {
    const provider = new MockNetworkProvider();
    const contract = new Contract(artifactTestBudgetMeasurement, [], { provider });
    const utxo = provider.addUtxo(contract.address, randomUtxo({ satoshis: 100_000n }));

    const buildComputeTx = (n: bigint, padding: number = 0, pass: boolean = true): BuiltTransaction =>
      new TransactionBuilder({ provider })
        .addInput(utxo, contract.unlock.spendCompute(n, pass, new Uint8Array(padding)))
        .addOutput({ to: contract.address, amount: 80_000n })
        .build();

    it('should measure over-budget op-cost inputs and size unused padding', async () => {
      const tableSpy = vi.spyOn(console, 'table').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      // Within budget: requiredPaddingBytes is 0 and table omits Required Padding column
      const [inBudget] = buildComputeTx(20n).getVmResourceUsage(true);
      expect(inBudget.requiredPaddingBytes).toEqual(0);
      expect(tableSpy.mock.calls[0][0][0]).not.toHaveProperty('Required Padding');

      // Over budget: debug() and MockNetworkProvider still reject, while getVmResourceUsage() measures
      const overBudgetTx = buildComputeTx(200n);
      expect(() => overBudgetTx.debug()).toThrow(AuthenticationErrorBch2025Additions.excessiveOperationCost);
      await expect(provider.sendRawTransaction(overBudgetTx.hex)).rejects.toThrow(
        AuthenticationErrorBch2025Additions.excessiveOperationCost,
      );

      const [overBudget] = overBudgetTx.getVmResourceUsage(true);
      expect(overBudget.operationCost).toBeGreaterThan(overBudget.maximumOperationCost);
      expect(overBudget.maximumOperationCost).toEqual(overBudget.densityControlLength * 800);
      expect(overBudget.requiredPaddingBytes).toBeGreaterThan(0);
      expect(tableSpy.mock.calls[1][0][0]).toHaveProperty(
        'Required Padding',
        `${overBudget.requiredPaddingBytes.toLocaleString('en')} bytes`,
      );

      logSpy.mockRestore();
      tableSpy.mockRestore();

      // Applying the reported padding passes debug() and clears requiredPaddingBytes
      const paddedTx = buildComputeTx(200n, overBudget.requiredPaddingBytes);
      expect(() => paddedTx.debug()).not.toThrow();
      expect(paddedTx.getVmResourceUsage()[0].requiredPaddingBytes).toEqual(0);

      // With partial padding already present, requiredPaddingBytes gives the exact additional bytes needed
      const partialPadding = 300;
      const [partial] = buildComputeTx(200n, partialPadding).getVmResourceUsage();
      const exactPadding = partialPadding + partial.requiredPaddingBytes;
      expect(() => buildComputeTx(200n, exactPadding).debug()).not.toThrow();
      expect(() => buildComputeTx(200n, exactPadding - 1).debug()).toThrow(
        AuthenticationErrorBch2025Additions.excessiveOperationCost,
      );
    });

    it('should measure over-budget hashing and size unused padding', () => {
      const buildHashTx = (padding: number = 0): BuiltTransaction =>
        new TransactionBuilder({ provider })
          .addInput(utxo, contract.unlock.spendHashes(5000n, new Uint8Array(padding)))
          .addOutput({ to: contract.address, amount: 90_000n })
          .build();

      const overBudgetTx = buildHashTx();
      expect(() => overBudgetTx.debug()).toThrow(AuthenticationErrorBch2025Additions.excessiveHashing);

      const [usage] = overBudgetTx.getVmResourceUsage();
      expect(usage.hashDigestIterations).toBeGreaterThan(usage.maximumHashDigestIterations);
      expect(usage.operationCost).toBeLessThanOrEqual(usage.maximumOperationCost);
      expect(usage.requiredPaddingBytes).toBeGreaterThan(0);

      expect(() => buildHashTx(usage.requiredPaddingBytes).debug()).not.toThrow();
    });

    it('should measure over-budget signature checks and size unused padding', () => {
      const sigContract = new Contract(artifactTestSigCheckBudget, [alicePub], { provider });
      const sigUtxo = provider.addUtxo(sigContract.address, randomUtxo({ satoshis: 100_000n }));

      const msg = new Uint8Array([1, 2, 3]);
      const sig = secp256k1.signMessageHashSchnorr(alicePriv, sha256(msg));
      if (typeof sig === 'string') throw new Error(sig);

      const buildSigTx = (padding: number = 0): BuiltTransaction =>
        new TransactionBuilder({ provider })
          .addInput(sigUtxo, sigContract.unlock.spend(sig, msg, new Uint8Array(padding)))
          .addOutput({ to: sigContract.address, amount: 90_000n })
          .build();

      const overBudgetTx = buildSigTx();
      expect(() => overBudgetTx.debug()).toThrow(AuthenticationErrorCommon.exceededMaximumSignatureCheckCount);

      const [usage] = overBudgetTx.getVmResourceUsage();
      expect(usage.signatureCheckCount).toBe(5);
      expect(usage.signatureCheckCount).toBeGreaterThan(usage.maximumSignatureCheckCount);
      expect(usage.requiredPaddingBytes).toBeGreaterThan(0);

      expect(() => buildSigTx(usage.requiredPaddingBytes).debug()).not.toThrow();
    });

    it('should throw when exceeding the maximum achievable budget ceiling', () => {
      // n = 4000 needs > 9.6M op-cost, above the (41 + 10,000) * 800 = 8,032,800 ceiling
      expect(() => buildComputeTx(4000n).getVmResourceUsage()).toThrow(
        AuthenticationErrorBch2025Additions.excessiveOperationCost,
      );
    });

    it('should still throw for failing requires and non-scalable VM limits', () => {
      expect(() => buildComputeTx(100n, 0, false).getVmResourceUsage()).toThrow(FailedRequireError);

      const overflowContract = new Contract(artifactTestControlStackOverflow, [], { provider });
      const overflowUtxo = provider.addUtxo(overflowContract.address, randomUtxo({ satoshis: 100_000n }));
      const overflowTx = new TransactionBuilder({ provider })
        .addInput(overflowUtxo, overflowContract.unlock.spend(50n, new Uint8Array(0)))
        .addOutput({ to: overflowContract.address, amount: 90_000n })
        .build();

      expect(() => overflowTx.getVmResourceUsage()).toThrow(AuthenticationErrorCommon.exceededMaximumControlStackDepth);
    });

    it('should measure mixed in-budget and over-budget inputs in one transaction', () => {
      const utxo1 = provider.addUtxo(contract.address, randomUtxo({ satoshis: 50_000n }));
      const tx = new TransactionBuilder({ provider })
        .addInput(utxo, contract.unlock.spendCompute(20n, true, new Uint8Array(0)))
        .addInput(utxo1, contract.unlock.spendCompute(200n, true, new Uint8Array(0)))
        .addOutput({ to: contract.address, amount: 140_000n })
        .build();

      const [usage0, usage1] = tx.getVmResourceUsage();
      expect(usage0.requiredPaddingBytes).toEqual(0);
      expect(usage1.operationCost).toBeGreaterThan(usage1.maximumOperationCost);
      expect(usage1.requiredPaddingBytes).toBeGreaterThan(0);
    });
  });
});

describe('Debugging tests - user-defined function frames', () => {
  const provider = new MockNetworkProvider();

  const contract = new Contract(artifactTestFunctionDebugging, [], { provider });
  const contractUtxo = provider.addUtxo(contract.address, randomUtxo());

  const importedContract = new Contract(artifactTestImportedFunctionDebugging, [], { provider });
  const importedUtxo = provider.addUtxo(importedContract.address, randomUtxo());

  const definedContract = new Contract(artifactTestFunctionDebuggingDefined, [], { provider });
  const definedUtxo = provider.addUtxo(definedContract.address, randomUtxo());

  const importedDefinedContract = new Contract(artifactTestImportedFunctionDebuggingDefined, [], { provider });
  const importedDefinedUtxo = provider.addUtxo(importedDefinedContract.address, randomUtxo());

  it('attributes a console.log inside an inlined function to the function source line', () => {
    const transaction = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.spend(5n))
      .addOutput({ to: contract.address, amount: 10000n })
      .build();

    expect(transaction).toLog(new RegExp('^\\[Input #0] Test.cash:3 checking 5$'));
  });

  it('attributes a require failing inside an inlined function to the function source line', () => {
    const transaction = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.spend(0n))
      .addOutput({ to: contract.address, amount: 10000n })
      .build();

    // The artifact's inline ranges tie the merged require back to the function's own frame, so
    // inlining is transparent: the failure reads like the defined variant below
    expect(transaction).toFailRequireWith(
      'Test.cash:4 Require statement failed at input 0 in contract Test, function checkValue (Test.cash, line 4) with the following message: value must be positive.',
    );
    expect(transaction).toFailRequireWith('Failing statement: require(value > 0, "value must be positive")');
  });

  it('still attributes a contract-level require to the contract source line', () => {
    const transaction = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.spend(100n))
      .addOutput({ to: contract.address, amount: 10000n })
      .build();

    expect(transaction).toFailRequireWith(
      'Test.cash:10 Require statement failed at input 0 in contract Test.cash at line 10 with the following message: x must be small.',
    );
    expect(transaction).toFailRequireWith('Failing statement: require(x < 100, "x must be small")');
  });

  it('shows a call stack when a require fails in a nested inlined function', () => {
    const nestedContract = new Contract(artifactTestNestedFunctions, [], { provider });
    const nestedUtxo = provider.addUtxo(nestedContract.address, randomUtxo());

    const transaction = new TransactionBuilder({ provider })
      .addInput(nestedUtxo, nestedContract.unlock.spend(0n))
      .addOutput({ to: nestedContract.address, amount: 10000n })
      .build();

    expect(transaction).toFailRequireWith(
      'Test.cash:3 Require statement failed at input 0 in contract Test, function assertPositive (Test.cash, line 3) with the following message: value must be positive.',
    );
    expect(transaction).toFailRequireWith(`  at assertPositive (Test.cash:3) — require(value > 0, "value must be positive");
  at validate (Test.cash:7) — assertPositive(amount)
  at Test.cash:13 — validate(x)`);
  });

  it('shows a call stack when a require fails in a nested defined function', () => {
    const nestedContract = new Contract(artifactTestNestedFunctionsDefined, [], { provider });
    const nestedUtxo = provider.addUtxo(nestedContract.address, randomUtxo());

    const transaction = new TransactionBuilder({ provider })
      .addInput(nestedUtxo, nestedContract.unlock.spend(0n))
      .addOutput({ to: nestedContract.address, amount: 10000n })
      .build();

    // The trace is identical to the inlined variant: runtime callers come from the VM's control
    // stack instead of inline ranges, but the displayed stack is the same
    expect(transaction).toFailRequireWith(
      'Test.cash:3 Require statement failed at input 0 in contract Test, function assertPositive (Test.cash, line 3) with the following message: value must be positive.',
    );
    expect(transaction).toFailRequireWith(`  at assertPositive (Test.cash:3) — require(value > 0, "value must be positive");
  at validate (Test.cash:7) — assertPositive(amount)
  at Test.cash:13 — validate(x)`);
  });

  it('shows a call stack across imported functions', () => {
    const nestedContract = new Contract(artifactTestNestedImportedFunctions, [], { provider });
    const nestedUtxo = provider.addUtxo(nestedContract.address, randomUtxo());

    const transaction = new TransactionBuilder({ provider })
      .addInput(nestedUtxo, nestedContract.unlock.spend(0n))
      .addOutput({ to: nestedContract.address, amount: 10000n })
      .build();

    expect(transaction).toFailRequireWith(
      'nested_helpers.cash:3 Require statement failed at input 0 in contract Test, function assertPositive (nested_helpers.cash, line 3) with the following message: value must be positive.',
    );
    expect(transaction)
      .toFailRequireWith(`  at assertPositive (nested_helpers.cash:3) — require(value > 0, "value must be positive");
  at validate (nested_helpers.cash:7) — assertPositive(amount)
  at Test.cash:6 — validate(x)`);
  });

  it('shows a call stack when an inlined function calls a defined function', () => {
    const inlinedCallingDefinedContract = new Contract(artifactTestInlinedCallingDefined, [], { provider });
    const inlinedCallingDefinedUtxo = provider.addUtxo(inlinedCallingDefinedContract.address, randomUtxo());

    const transaction = new TransactionBuilder({ provider })
      .addInput(inlinedCallingDefinedUtxo, inlinedCallingDefinedContract.unlock.spend(0n))
      .addOutput({ to: inlinedCallingDefinedContract.address, amount: 10000n })
      .build();

    // The invoke of bigCheck sits inside the inlined wrapper's body within the contract; the
    // inline range and the invoke's position within it give wrapper its own hop
    expect(transaction).toFailRequireWith(
      'Test.cash:3 Require statement failed at input 0 in contract Test, function bigCheck (Test.cash, line 3) with the following message: v must be positive.',
    );
    expect(transaction).toFailRequireWith(`  at bigCheck (Test.cash:3) — require(v > 0, "v must be positive");
  at wrapper (Test.cash:8) — bigCheck(v)
  at Test.cash:13 — wrapper(x)`);
  });

  it('shows a call stack alternating between defined and inlined functions', () => {
    const mixedContract = new Contract(artifactTestMixedNestedFunctions, [], { provider });
    const mixedUtxo = provider.addUtxo(mixedContract.address, randomUtxo());

    const transaction = new TransactionBuilder({ provider })
      .addInput(mixedUtxo, mixedContract.unlock.spend(0n))
      .addOutput({ to: mixedContract.address, amount: 10000n })
      .build();

    // The inlined innerCheck attributes through deepHelper's inline ranges; the runtime hops come
    // from the VM's control stack, with the inlined middle recovered from the position of the
    // deepHelper invoke within middle's inline range in outerHelper
    expect(transaction).toFailRequireWith(
      'Test.cash:3 Require statement failed at input 0 in contract Test, function innerCheck (Test.cash, line 3) with the following message: v must be positive.',
    );
    expect(transaction).toFailRequireWith(`  at innerCheck (Test.cash:3) — require(v > 0, "v must be positive");
  at deepHelper (Test.cash:7) — innerCheck(v)
  at middle (Test.cash:12) — deepHelper(v)
  at outerHelper (Test.cash:16) — middle(v)
  at Test.cash:21 — outerHelper(x)`);
  });

  it('attributes a multiline require failing inside an inlined function with its full statement', () => {
    const multilineContract = new Contract(artifactTestMultilineFunctionRequire, [], { provider });
    const multilineUtxo = provider.addUtxo(multilineContract.address, randomUtxo());

    const transaction = new TransactionBuilder({ provider })
      .addInput(multilineUtxo, multilineContract.unlock.spend(0n))
      .addOutput({ to: multilineContract.address, amount: 10000n })
      .build();

    expect(transaction).toFailRequireWith(
      'Test.cash:3 Require statement failed at input 0 in contract Test, function checkRange (Test.cash, line 3) with the following message: value must be positive.',
    );
    expect(transaction).toFailRequireWith(`Failing statement: require(
    value > 0,
    "value must be positive"
  )`);
    // In the call stack display, the multiline statement is flattened to a single line
    expect(transaction).toFailRequireWith('at checkRange (Test.cash:3) — require( value > 0, "value must be positive" )');
  });

  it('attributes a require failing inside an inlined imported function to the imported function', () => {
    const transaction = new TransactionBuilder({ provider })
      .addInput(importedUtxo, importedContract.unlock.spend(0n))
      .addOutput({ to: importedContract.address, amount: 10000n })
      .build();

    // Inlining is transparent for debugging: the failure reads exactly like the defined
    // (OP_DEFINE'd) form of the same function — see the defined variants below
    expect(transaction).toFailRequireWith(
      'function_helpers.cash:3 Require statement failed at input 0 in contract Test, function assertPositive (function_helpers.cash, line 3) with the following message: value must be positive.',
    );
    expect(transaction).toFailRequireWith('Failing statement: require(value > 0, "value must be positive")');
  });

  it('attributes a console.log inside an inlined imported function to the imported file', () => {
    const transaction = new TransactionBuilder({ provider })
      .addInput(importedUtxo, importedContract.unlock.spend(5n))
      .addOutput({ to: importedContract.address, amount: 10000n })
      .build();

    expect(transaction).toLog(new RegExp('^\\[Input #0] function_helpers.cash:2 checking 5$'));
  });

  it('attributes a console.log inside an imported function frame to the imported file', () => {
    const transaction = new TransactionBuilder({ provider })
      .addInput(importedDefinedUtxo, importedDefinedContract.unlock.spend(5n))
      .addOutput({ to: importedDefinedContract.address, amount: 10000n })
      .build();

    expect(transaction).toLog(new RegExp('^\\[Input #0] function_helpers.cash:2 checking 5$'));
  });

  it('attributes a require failing inside an imported function frame to the imported file', () => {
    const transaction = new TransactionBuilder({ provider })
      .addInput(importedDefinedUtxo, importedDefinedContract.unlock.spend(0n))
      .addOutput({ to: importedDefinedContract.address, amount: 10000n })
      .build();

    expect(transaction).toFailRequireWith(
      'function_helpers.cash:3 Require statement failed at input 0 in contract Test, function assertPositive (function_helpers.cash, line 3) with the following message: value must be positive.',
    );
    expect(transaction).toFailRequireWith('Failing statement: require(value > 0, "value must be positive")');
  });

  it('binds multi-return values to destructuring targets in declared order', () => {
    const multiReturnContract = new Contract(artifactTestMultiReturn, [], { provider });
    const multiReturnUtxo = provider.addUtxo(multiReturnContract.address, randomUtxo());

    // 13 / 3 = 4 remainder 1: both requires only pass if q binds the first return value and r the last
    const transaction = new TransactionBuilder({ provider })
      .addInput(multiReturnUtxo, multiReturnContract.unlock.spend(13n))
      .addOutput({ to: multiReturnContract.address, amount: 10000n })
      .build();

    expect(transaction).not.toFailRequire();

    // 14 / 3 = 4 remainder 2: the remainder require fails and attributes to its own line
    const failingTransaction = new TransactionBuilder({ provider })
      .addInput(multiReturnUtxo, multiReturnContract.unlock.spend(14n))
      .addOutput({ to: multiReturnContract.address, amount: 10000n })
      .build();

    expect(failingTransaction).toFailRequireWith(
      'Test.cash:10 Require statement failed at input 0 in contract Test.cash at line 10 with the following message: remainder should be 1.',
    );
  });

  it('logs intermediate results that get optimised out inside a function', () => {
    const intermediateContract = new Contract(artifactTestFunctionIntermediateResults, [alicePub], { provider });
    const intermediateUtxo = provider.addUtxo(intermediateContract.address, randomUtxo());

    const transaction = new TransactionBuilder({ provider })
      .addInput(intermediateUtxo, intermediateContract.unlock.spend())
      .addOutput({ to: intermediateContract.address, amount: 10000n })
      .build();

    const expectedHash = binToHex(sha256(alicePub));
    expect(transaction).toLog(new RegExp(`^\\[Input #0] Test.cash:4 0x${expectedHash}$`));
  });

  it('renders source-mapped function definitions in the BitAuth IDE template', () => {
    const transaction = new TransactionBuilder({ provider })
      .addInput(definedUtxo, definedContract.unlock.spend(5n))
      .addOutput({ to: definedContract.address, amount: 10000n })
      .build();

    const template = transaction.getLibauthTemplate();
    const lockScript = template.scripts[getLockScriptName(definedContract)].script;

    // The function body is rendered as a `<...>` push group annotated with its own source lines
    expect(lockScript).toContain('/* function checkValue(int value) {');
    expect(lockScript).toContain('> OP_0 OP_DEFINE');
    expect(lockScript).toContain('OP_0 OP_INVOKE');
  });

  it('renders imported function definitions with their import provenance in the BitAuth IDE template', () => {
    const transaction = new TransactionBuilder({ provider })
      .addInput(importedDefinedUtxo, importedDefinedContract.unlock.spend(5n))
      .addOutput({ to: importedDefinedContract.address, amount: 10000n })
      .build();

    const template = transaction.getLibauthTemplate();
    const lockScript = template.scripts[getLockScriptName(importedDefinedContract)].script;

    expect(lockScript).toContain('>>> imported from function_helpers.cash');
    expect(lockScript).toContain('/* function assertPositive(int value) {');
    expect(lockScript).toContain('> OP_0 OP_DEFINE');
  });

  it('renders an inlined function body without a definition or invocation', () => {
    const transaction = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.spend(5n))
      .addOutput({ to: contract.address, amount: 10000n })
      .build();

    const template = transaction.getLibauthTemplate();
    const lockScript = template.scripts[getLockScriptName(contract)].script;

    expect(lockScript).not.toContain('OP_DEFINE');
    expect(lockScript).not.toContain('OP_INVOKE');
    expect(lockScript).toContain('require(value > 0, "value must be positive")');
  });

  it('attributes a failing final require ending in a defined function call to the correct require', () => {
    const finalRequireContract = new Contract(artifactTestFinalRequireDefinedFunction, [], { provider });
    const finalRequireUtxo = provider.addUtxo(finalRequireContract.address, randomUtxo());

    const transaction = new TransactionBuilder({ provider })
      .addInput(finalRequireUtxo, finalRequireContract.unlock.spend(2n, 3n))
      .addOutput({ to: finalRequireContract.address, amount: 10000n })
      .build();

    expect(transaction).toFailRequireWith(
      'Test.cash:9 Require statement failed at input 0 in contract Test.cash at line 9 with the following message: b must be valid.',
    );
    expect(transaction).toFailRequireWith('Failing statement: require(isValid(b), "b must be valid");');
  });
});
