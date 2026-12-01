We use [pnpm](https://pnpm.io/) workspaces for monorepo management. So to get started, clone this repository and run `pnpm install` in the root directory to install all dependencies for all packages and build them.

When updating code in one package, you can run `pnpm build` in the root directory to build all packages so the changes get propagated to the other packages as well. If you're already in a package directory, you can run the following command to do so:

```bash
pnpm -w build
```

The packages depend on each other through the `workspace:^` protocol, so inside this repository they always use the local version of each other. The website in the `website/` directory is a separate project with its own lockfile. Run `pnpm install` inside that directory to install its dependencies.

### Publishing a release

To publish a new release, we take the following steps in the root directory:

1. Run `pnpm update-version 'x.x.x'` to bump the version of all packages and the compiler's version constant.
2. Commit and push the version bump. pnpm refuses to publish when there are uncommitted changes, or when the branch is not up to date with its remote.
3. Run `pnpm publish-all` to publish the release.

By default, pnpm only publishes from the `master` branch. In case of a tagged release (such as `next`) that is published from a different branch, we pass the tag and the branch to publish from:

```bash
pnpm publish-all --tag next --publish-branch next
```

Releases always need to be published through pnpm (not `npm publish`), since pnpm replaces the `workspace:^` dependencies with the actual version range (e.g. `^0.14.0`) in the published packages.

## cashc

### Prerequisites

In order to use the `antlr` command line tool when updating CashScript's grammar file, you need to have it installed.

On macOS you can install it using Homebrew:

```bash
brew install antlr
```

On Linux you can install it using apt:

```bash
sudo apt install antlr4
```

For other platforms, refer to the [Antlr website](https://www.antlr.org/).

### Updating the grammar

When updating the grammar file in `src/grammar/CashScript.g4`, we also need to make sure that the generated parser is updated. To do this, run the following command in the `packages/cashc` directory:

```bash
pnpm antlr
```

## cashscript

### Running tests

By default, running tests in the `cashscript` package runs against a local simulated `mocknet`. To run them against the real-world chipnet, you can use the `TESTS_USE_CHIPNET` environment variable. This uses chipnet contracts, which requires the test accounts to have some chipnet BCH.

```bash
# Run all tests using chipnet
TESTS_USE_CHIPNET=true pnpm test
```

To run specific tests, you can use the `-t` flag to match the name mentioned in the `it` or `describe` block:

```bash
# Run all tests in the 'Transaction Builder' describe block (test/e2e/transaction-builder/TransactionBuilder.test.ts)
pnpm test -t 'Transaction Builder'
```

## Code Coverage

New contributions have a code coverage target of 90%+. You can run `pnpm test --coverage` to see the coverage report before submitting a PR.
