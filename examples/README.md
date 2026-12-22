# CashScript examples
This folder contains a number of example CashScript contracts to show off its functionality and usage. The `.cash` files contain example contracts, and the `.ts`/`.js` files contain example usage of the CashScript SDK with these contracts.

The "Hello World" of cash contracts is defining the P2PKH pattern inside a cash contract, which can be found under [`p2pkh.cash`](/examples/p2pkh.cash). Its usage can be found under [`p2pkh.ts`](/examples/p2pkh.ts).

## Running the examples
To run the examples, clone this repository and navigate to the `examples/` directory. The examples are part of this repository's [pnpm](https://pnpm.io/) workspace and use the local version of the SDK, so be sure to run `pnpm install` inside the `examples/` directory, which installs all required packages and builds the SDK.

```bash
git clone git@github.com:CashScript/cashscript.git
cd cashscript/examples
pnpm install
```

All `.ts` files can then be executed with `tsx`.

```bash
npm install -g tsx
tsx p2pkh.ts
```

All `.js` files can be executed with `node`.

```bash
node p2pkh.js
```
