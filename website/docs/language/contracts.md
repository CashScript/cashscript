---
title: Contract Structure
---

Contracts in CashScript are somewhat similar to classes in object-oriented languages. A notable difference is that there is no mutable state. So once a contract is instantiated with certain parameters, these values cannot change. Instead, functions can be called on the contract that act on the contract's values to spend money from the contract. The extension of CashScript source code files is `.cash`, and the structure of these source files is explained below.

## Pragma
A contract file may start with a pragma directive to indicate the CashScript version the contract was written for. This ensures that a contract is not compiled with an unsupported compiler version. The pragma directive follows regular [semantic versioning (SemVer)](https://semver.npmjs.com/) rules.

:::caution
Contract authors should be careful when allowing a range of versions to check that no breaking changes to the compiler were introduced in these versions which would result in different bytecode and smart contract address.
:::

#### Example
```solidity
pragma cashscript ^0.14.0;
pragma cashscript >= 0.14.0 < 0.14.2;
```

## Constructor
A CashScript constructor works slightly differently than what you might be used to in regular object-oriented languages. It is not possible to define any statements inside the constructor, as the constructor is only used to store values in the contract. Because of this limited nature, there is no separate `constructor` function, but instead the parameters are specified directly on the class definition.

#### Example
```solidity
pragma cashscript ^0.14.0;

contract HTLC(pubkey sender, pubkey recipient, int expiration, bytes32 hash) {
    ...
}
```

### Constructor Arguments

The constructor arguments are provided when initializing a specific instance of a smart contract. The provided constructor arguments are added to the start of the contract's script before the opcode logic. Because the constructor arguments are part of the full smart contract script, they are conceptually similar to hard-coded values in your contract logic. Constructor arguments are a way to create 'global variables' accessible from different functions inside your contract. Note that constructor arguments are variables and can be reassigned inside the contract functions.

:::info
The typings for the constructor arguments are only semantic and used when initializing the contract with the SDK. This means when not using the SDK you could still pass a different byte length item to `bytes32 hash`.
:::

:::note
Upon initialization of the contract, constructor parameters are encoded and added to the contract's bytecode in the reversed order of their declaration. This can be important when manually constructing the contract locking script for debugging or optimization purposes.
:::

## Functions
The main construct in a CashScript contract is the function. A contract can contain one or multiple functions that can be executed to trigger transactions that spend money from the contract. At its core, the result of a function is just a yes or no answer to the question 'Can money be sent out of this contract?'. However, by using 'covenants it's possible to specify additional conditions — like restricting *where* money can be sent. To learn more about covenants, refer to the [CashScript Covenants Guide](/docs/design/covenants).

#### Example
```solidity
pragma cashscript ^0.14.0;

contract TransferWithTimeout(pubkey sender, pubkey recipient, int timeout) {
    function transfer(sig recipientSig) {
        ...
    }

    function timeout(sig senderSig) {
        ...
    }
}
```

:::note
The functions described here are top-level contract functions, which act as the entry points for spending from the contract. CashScript also supports user-defined reusable functions that are declared at the top level of a file (outside the contract) and can be called from contract functions and from each other. See [User-defined functions](#user-defined-functions) below.
:::

### Function Arguments

Function arguments are provided by the user in the unlocking script of the transaction inputs when spending from the contract. Note that function arguments are variables and can be reassigned inside the function body.

Because the arguments are provided by the user when spending from the contract, these are 'untrusted arguments'. This means that these arguments can be crafted in a specific way by anyone to see if they can exploit the contract logic.

:::note
Function parameters are passed in the reversed order of their declaration, but may be reordered by the compiler when enforcing function parameter types. This can be important when debugging, optimizing or when creating transactions manually.
:::

By default the compiler enforces the byte length of bounded bytes parameters such as `bytes20` and `bytes32`, and converts `bool` parameters to a real boolean value. Other parameter types (`int`, `string`, unbounded `bytes`, `pubkey`, `sig` and `datasig`) are **not** checked at the contract level: for those the type information is only used by the SDK to check the arguments during transaction building. See the [`enforceFunctionParameterTypes`](/docs/compiler#enforcefunctionparametertypes) compiler option.

## User-defined functions
Reusable functions are declared at the **top level** of a `.cash` file, outside the contract. The compiler chooses between inlining their bodies and sharing them with the BCH VM's native function opcodes (`OP_DEFINE`/`OP_INVOKE`), based on the resulting bytecode size. Single-use functions are inlined; recursive functions remain shared definitions.

A function may return a **single value** using a `returns (T)` clause, and is called from contract functions or from other top-level functions:

```solidity
pragma cashscript ^0.14.0;

function double(int a) returns (int) {
    return a * 2;
}

function addThenDouble(int a, int b) returns (int) {
    return double(a + b);
}

contract Example() {
    function spend(int x) {
        require(addThenDouble(x, 1) == 8);
    }
}
```

A function without a `returns` clause is a **void** function — it performs only `require` checks and is called as a statement:

```solidity
function requirePositive(int a) {
    require(a > 0);
}

contract Example() {
    function spend(int x) {
        requirePositive(x);
        require(x < 100);
    }
}
```

A function can also return **multiple values** by declaring `returns (T1, T2, ...)` and returning a comma-separated list. A call to such a function must be destructured into exactly one variable per return value:

```solidity
function divmod(int a, int b) returns (int, int) {
    return a / b, a % b;
}

contract Example() {
    function spend(int x) {
        int quotient, int remainder = divmod(x, 3);
        require(quotient == 4);
        require(remainder == 1);
    }
}
```

You can also destructure the return value into existing variables instead of declaring new ones:

```solidity
function nextFib(int a, int b) returns (int, int) {
    return b, a + b;
}

contract Example() {
    function spend(int fib5) {
        int current = 0;
        int next = 1;
        for (int i = 0; i < 5; i = i + 1) {
            (current, next) = nextFib(current, next);
        }
        require(current == fib5);
    }
}
```

Declarations and reassignments can be mixed freely in a single destructuring (e.g. `(current, next, int fresh) = step(current, next);`). Inside loops and branches, listing reassignments before declarations compiles to smaller bytecode, as explained in the [optimization guide](/docs/design/optimization#5-reassign-before-you-declare).

:::info
`checkSig`, `checkMultiSig` and `this.activeBytecode` cannot be used inside a user-defined function, since they would apply to the function body rather than the contract. Use them in a contract function instead (`checkDataSig` is allowed).
:::

### Limitations
This first version of user-defined functions is intentionally limited in scope:

- A value-returning function must end with a single `return` statement (no early or conditional returns — compute into a variable and return it at the end).
- A void function must end with a `require` statement, just like contract functions (when it ends with an if-statement or loop, every branch must end with a `require`).
- A contract function cannot end with a call to a void function, it must still end with a `require` statement itself.

:::note
Recursive and mutually recursive functions are allowed and compile fine. At runtime the VM control stack is limited to 100 entries, shared between recursion depth and nested `if` and loop blocks, so excessively deep recursion will fail when the contract gets spent. In practice the operation cost limit is often reached before that.
:::

## Global constants
Global constants are declared at the **top level** of a `.cash` file, outside the contract, and can be used by contract functions and user-defined functions. Their initialiser is evaluated at compile time and must resolve to a single constant value: literals, references to previously declared constants, integer arithmetic (`+`, `-`, `*`, `/`, `%`) and string/bytes concatenation (`+`) are supported. Other expressions, such as casts, comparisons or function calls, are not.

```solidity
int constant MAX_ATTEMPTS = 3;
int constant TIMEOUT = 12; // 12 blocks
int constant EXTENDED_TIMEOUT = TIMEOUT + 6; // 18 blocks
bytes32 constant EMPTY_HASH = 0x0000000000000000000000000000000000000000000000000000000000000000;

contract Example() {
    function spend(int attempts) {
        require(attempts < MAX_ATTEMPTS);
        require(this.age >= EXTENDED_TIMEOUT);
    }
}
```

The resolved value must be assignable to the declared type. Constants may reference other constants, as long as those are declared (or imported) before they are used. Global constants are immutable, and their names share the global namespace with user-defined functions and built-in symbols. Parameters and local variables cannot shadow them.

Global constants do not become constructor arguments or mutable stack variables. The compiler treats them like zero-argument value-returning functions internally: small values and one-use constants are generally inlined, while larger values used repeatedly can be shared with `OP_DEFINE`/`OP_INVOKE`.

## Importing functions and constants from other files
Top-level functions and constants can be split across files and pulled in with an `import` directive, which makes the imported functions and constants available as if they were declared locally. A contract in an imported file is ignored. All `import` directives must appear at the **top of the file** after any `pragma` directives and before any constant, function or contract definitions. Cyclic imports are not allowed and result in a compile error.

Import paths starting with `./` or `../` are resolved relative to the importing file: from the filesystem when compiling with [`compileFile`](/docs/compiler#compilefile), or from the `files` compiler option when using [`compileString`](/docs/compiler#compilestring). Absolute import paths (starting with `/`) are not supported.

```solidity
// math.cash
int constant FACTOR = 2;

function double(int a) returns (int) {
    return a * FACTOR;
}
```

```solidity
// main.cash
pragma cashscript ^0.14.0;
import "./math.cash";

contract Main() {
    function spend(int x) {
        require(double(x) == 8);
    }
}
```

Imported function and constant names share a single global namespace, so a name may only be defined once across the whole import graph. Files reached through more than one import path (diamond imports) are resolved once.

Imported files can declare their own [`pragma` directives](#pragma), and every pragma across the whole import graph — the main file and all (transitively) imported files — must be satisfied by the compiler version.

### Importing from npm packages
Other import paths are treated as package imports and are resolved from `node_modules`, mirroring Node.js module resolution. This makes it possible to publish reusable CashScript functions as npm packages and import them by package name. The import path must contain the full path of the `.cash` file within the package.

```solidity
pragma cashscript ^0.14.0;
import "@example/math-lib/math.cash";

contract Main() {
    function spend(int x) {
        require(double(x) == 8);
    }
}
```

Relative imports *inside* an imported package are resolved relative to the package's own files, so packages can split their functions across multiple internal files. Like in Node.js, symlinks are followed to the package's actual location, so packages installed with pnpm or linked with `npm link` resolve their own dependencies from where they are installed.

When compiling with [`compileString`](/docs/compiler#compilestring), package files are provided in the `files` compiler option under their import path prefixed with `package:`. The example above would require a `files` key of `package:@example/math-lib/math.cash`.

## Statements
CashScript functions are made up of a collection of statements that determine whether money may be spent from the contract.

### require()
The most important statement of CashScript contracts is the `require` statement. This statement takes a boolean expression and checks that it evaluates to `true`. If it evaluates to `false` instead, the transaction fails. This statement is used to ensure that the requirements are met to spend money from the contract.

The `require` statement can also take an optional error message as a second argument. This can be used to provide more information about why the transaction failed when running the transaction in debug mode. You can read more about debugging in the [debugging guide](/docs/guides/debugging).

:::note
The error message in a `require` statement is only available in debug evaluation of a transaction, so the error message has no impact on the compiled bytecode or regular (non-debug) execution.
:::

#### Example
```solidity
pragma cashscript ^0.14.0;

contract P2PKH(bytes20 pkh) {
    function spend(pubkey pk, sig s) {
        require(hash160(pk) == pkh, "Public Key does not match");
        require(checkSig(s, pk));
    }
}
```

### Variable declaration
Variables can be declared by specifying their type and name. All variables need to be initialised at the time of their declaration, but can be reassigned later on — unless specifying the `constant` keyword. Since CashScript is strongly typed and has no type inference, it is not possible to use keywords such as `var` or `let` to declare variables.

:::note
CashScript disallows variable shadowing, and the compiler emits a warning for unused variables unless they are explicitly marked `unused`.
:::

#### Example
```solidity
int myNumber = 3000;
string constant myString = 'Bitcoin Cash';
```

### Intentionally unused values

A parameter or local variable that is declared but never used results in a compiler warning. If the variable is intended to be unused, this warning can be silenced by marking the variable as `unused`. Unused parameters and local variables are dropped from the stack immediately after their declaration, and no [parameter type enforcement](/docs/compiler#enforcefunctionparametertypes) is generated for unused parameters.

Some use cases for intentionally unused values include padding the contract bytecode in order to get a higher opcost budget, or nonces in order to differentiate between similar contracts.

The compiler also warns when a value is assigned to a variable that is never read afterwards, since such an assignment has no effect on the contract.

#### Example

```solidity
contract Versioned(bytes unused reserved) {
    function spend(int value, bytes unused padding) {
        int unused discarded = value + 1;
        require(value == 1);
    }
}
```

### Variable assignment
After their initial declaration, any variable can be reassigned later on. CashScript supports regular assignment with `=`, the compound assignment operators `+=` and `-=`, and the increment and decrement operators `++` and `--`. The `+=` operator also works as concatenation on `bytes` and `string` variables. The `-=`, `++` and `--` operators are only valid on `int` variables.

#### Example
```solidity
i = i + 1;
hashedValue = sha256(hashedValue);
myString = 'Cash';

counter += 2;
counter -= 1;
counter++;
counter--;
```

### If statements
If and if-else statements follow usual semantics known from languages like C or JavaScript. If the condition within the `if` statement evaluates to `true`, the block of code within the `if` statement is executed. If the condition evaluates to `false`, the block of code within the optional `else` statement is executed.

:::note
There is no implicit type conversion from non-boolean to boolean types. So `if (1) { ... }` is not valid CashScript and should instead be written as `if (bool(1)) { ... }`
:::

#### Example
```solidity
pragma cashscript ^0.14.0;

contract OneOfTwo(bytes20 pkh1, bytes32 hash1, bytes20 pkh2, bytes32 hash2) {
    function spend(pubkey pk, sig s, bytes message) {
        require(checkSig(s, pk));
        bytes20 pkh = hash160(pk);

        if (pkh == pkh1) {
            require(sha256(message) == hash1);
        } else if (pkh == pkh2) {
            require(sha256(message) == hash2);
        } else {
            require(false); // fail
        }
    }
}
```

### Loops

CashScript supports `for`, `while` and `do-while` loops. It currently does not support `break` and `continue` statements.

#### for loop

For loops are the main loop construct in CashScript and has a similar syntax to languages like JavaScript or C. The loop header consists of three parts: the initialization, the condition and the update. The initialization is executed only once before the loop starts. The condition is checked before each iteration of the loop. The update is executed after each iteration of the loop.

#### Example
```solidity
pragma cashscript ^0.14.0;

contract NoTokensAllowed() {
    function spend() {
        // Loop over all inputs (variable length), and make sure that none of them contain tokens
        // Note: this contract only illustrates the loop, it places no restriction on who can spend it
        for (int inputIndex = 0; inputIndex < tx.inputs.length; inputIndex++) {
            require(tx.inputs[inputIndex].tokenCategory == 0x);
        }
    }
}
```

#### while loop

While loops execute their body as long as the condition holds, checking the condition before each iteration. They're useful when the number of iterations depends on values that change inside the body, so a for-style counter doesn't fit.

#### Example
```solidity
pragma cashscript ^0.14.0;

contract PartialFill(int minPayout) {
    function spend() {
        int totalPaid = 0;
        int i = 0;

        // Sum output values until the minimum payout is met. The number of outputs
        // needed depends on the values themselves, so it's not known up-front.
        // Note: this contract only illustrates the loop, it does not restrict who receives the outputs
        while (totalPaid < minPayout) {
            totalPaid = totalPaid + tx.outputs[i].value;
            i = i + 1;
        }

        require(totalPaid >= minPayout);
    }
}
```

#### do-while loop

Do-while loops execute their body first, then check the condition. The body is guaranteed to run at least once even if the condition is initially false. This is useful when a step needs to happen unconditionally before deciding whether to continue.

#### Example
```solidity
pragma cashscript ^0.14.0;

contract HashChainLock(bytes32 hashLock) {
    function spend(bytes32 preimage) {
        bytes32 current = preimage;

        // Hash at least once before checking. Using a while loop would let anyone
        // unlock the contract by passing hashLock itself as the preimage.
        // Note: the number of iterations is limited by the VM's hashing and operation cost limits
        do {
            current = hash256(current);
        } while (current != hashLock);

        require(current == hashLock);
    }
}
```

### console.log()
The `console.log` statement can be used to log values during debug evaluation of a transaction. Any variables or primitive values (such as ints, strings, bytes, etc) can be logged. You can read more about debugging in the [debugging guide](/docs/guides/debugging).

:::note
Logging is only available in debug evaluation of a transaction, but has no impact on the compiled bytecode or regular (non-debug) execution.
:::

#### Example
```solidity
pragma cashscript ^0.14.0;

contract P2PKH(bytes20 pkh) {
    function spend(pubkey pk, sig s) {
        bytes20 hashedPk = hash160(pk);

        // console.log can access any variable in the function scope
        console.log("passed public key: ", pk, ", hashed: ", hashedPk);
        console.log("expected pkh: ", pkh);

        require(hashedPk == pkh);
        require(checkSig(s, pk));
    }
}
```

## Scope

CashScript uses nested scopes for global constants, parameters, variables and global functions. There cannot be two identical names within the same scope or within a nested scope.

There are the following scopes in the nesting order:

- **Global scope** - contains global constants, global functions and built-in symbols (e.g. `sha256`, `hash160`, `checkSig`, etc.)
- **Contract scope** - contains contract parameters
- **Function scope** - contains function parameters and local variables
- **Local scope** - contains local variables introduced by control flow blocks (e.g. `if`, `else`)

#### Example
```solidity
// Global scope (contains global constants, functions and built-in symbols like sha256, hash160, checkSig, etc.)

// Contract scope (contains contract parameters - sender, recipient, timeout)
contract TransferWithTimeout(
    pubkey sender,
    pubkey recipient,
    int timeout
) {
    // Function scope (contains function parameters - recipientSig)
    function transfer(sig recipientSig) {
        require(checkSig(recipientSig, recipient));
    }

    // Function scope (contains function parameters - senderSig)
    function timeout(sig senderSig) {
        require(checkSig(senderSig, sender));

        // Local scope (contains local variable - newTimeout)
        // This is just an example local scope, not a real contract
        if (timeout > 100_000) {
            int newTimeout = 100_000;
            require(tx.time >= newTimeout);
        } else {
            require(tx.time >= timeout);
        }

        // After the local scope, 'newTimeout' is no longer accessible
    }
}

```

## Comments
Comments can be added anywhere in the contract file. Comment semantics are similar to languages like JavaScript or C. This means that single-line comments can be added with `// ...`, while multiline comments can be added with `/* ... */`.

#### Example
```solidity
// This is a single-line comment.

/*
This is a
multi-line comment.
*/
```
