import { hexToBin } from '@bitauth/libauth';
import { compileString } from 'cashc';
import { Contract, MockNetworkProvider, TransactionBuilder, randomToken, randomUtxo } from '../../src/index.js';

describe('Packed Commitment Structs (e2e)', () => {
  const loanVaultSource = `
    struct LoanState {
      byte id;
      bytes6 debt;
      byte redeemed;
    }

    contract LoanVault(LoanState initialMarker) {
      function repayWithUpdate(int payment) {
        LoanState loan = LoanState.check(tx.inputs[this.activeInputIndex].nftCommitment);
        require(loan.id == initialMarker.id, "Invalid loan id");
        require(loan.redeemed == 0x00, "Loan already redeemed");

        int currentDebt = int(loan.debt);
        require(payment > 0 && payment <= currentDebt, "Invalid repayment amount");

        LoanState updated = loan.with({ debt: toPaddedBytes(currentDebt - payment, 6) });
        require(tx.outputs[0].nftCommitment == updated, "Commitment mismatch");
      }

      function repayWithDestructuring(int payment) {
        LoanState { id, debt, redeemed } = LoanState.check(tx.inputs[this.activeInputIndex].nftCommitment);
        require(id == initialMarker.id, "Invalid loan id");
        require(redeemed == 0x00, "Loan already redeemed");

        int remaining = int(debt) - payment;
        require(remaining >= 0, "Payment exceeds debt");

        byte nextRedeemed = 0x00;
        if (remaining == 0) {
          nextRedeemed = 0x01;
        }

        LoanState next = LoanState({
          redeemed: nextRedeemed,
          id: id,
          debt: toPaddedBytes(remaining, 6),
        });
        require(tx.outputs[0].nftCommitment == next, "Commitment mismatch");
      }
    }
  `;

  it('spends a CashTokens covenant using .with() updates and reports exact require errors on failure', async () => {
    const artifact = compileString(loanVaultSource);
    expect(artifact.structs).toHaveLength(1);
    expect(artifact.structs?.[0].name).toBe('LoanState');

    const provider = new MockNetworkProvider();
    // Initial marker: id=0x01, debt=0x000000000000, redeemed=0x00
    const initialMarker = hexToBin('0100000000000000');
    const contract = new Contract(artifact, [initialMarker], { provider });

    // 1000 in 6-byte little-endian script number = 0xe80300000000
    // id=0x01, debt=1000 (e80300000000), redeemed=0x00
    const tokenCategory = randomToken().category;
    const inputCommitment = '01e8030000000000';
    // After paying 400 -> remaining debt = 600 = 0x580200000000
    const expectedOutputCommitment = '0158020000000000';

    const utxo = randomUtxo({
      satoshis: 100_000n,
      token: {
        category: tokenCategory,
        amount: 0n,
        nft: { capability: 'mutable', commitment: inputCommitment },
      },
    });
    provider.addUtxo(contract.tokenAddress, utxo);
    const [contractUtxo] = await contract.getUtxos();

    // Passing transaction using .with()
    const validTx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.repayWithUpdate(400n))
      .addOutput({
        to: contract.tokenAddress,
        amount: 99_000n,
        token: {
          category: tokenCategory,
          amount: 0n,
          nft: { capability: 'mutable', commitment: expectedOutputCommitment },
        },
      });

    expect(() => validTx.debug()).not.toThrow();
    await expect(validTx.send()).resolves.toBeDefined();

    // Failing transaction with payment > debt triggers exact custom require message & line
    const utxo2 = randomUtxo({
      satoshis: 100_000n,
      token: {
        category: tokenCategory,
        amount: 0n,
        nft: { capability: 'mutable', commitment: inputCommitment },
      },
    });
    provider.addUtxo(contract.tokenAddress, utxo2);
    const [contractUtxo2] = (await contract.getUtxos()).filter((u) => u.txid === utxo2.txid);

    const failingTx = new TransactionBuilder({ provider })
      .addInput(contractUtxo2, contract.unlock.repayWithUpdate(2000n))
      .addOutput({
        to: contract.tokenAddress,
        amount: 99_000n,
        token: {
          category: tokenCategory,
          amount: 0n,
          nft: { capability: 'mutable', commitment: expectedOutputCommitment },
        },
      });

    expect(failingTx).toFailRequireWith('Invalid repayment amount');
  });

  it('spends a CashTokens covenant using sequential-split destructuring and named struct literal', async () => {
    const artifact = compileString(loanVaultSource);
    const provider = new MockNetworkProvider();
    const initialMarker = hexToBin('0100000000000000');
    const contract = new Contract(artifact, [initialMarker], { provider });

    const tokenCategory = randomToken().category;
    // id=0x01, debt=1000 (e80300000000), redeemed=0x00
    const inputCommitment = '01e8030000000000';
    // Paying full 1000 -> remaining debt = 0 (000000000000), redeemed = 0x01
    const redeemedCommitment = '0100000000000001';

    const utxo = randomUtxo({
      satoshis: 100_000n,
      token: {
        category: tokenCategory,
        amount: 0n,
        nft: { capability: 'mutable', commitment: inputCommitment },
      },
    });
    provider.addUtxo(contract.tokenAddress, utxo);
    const [contractUtxo] = await contract.getUtxos();

    const tx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.repayWithDestructuring(1000n))
      .addOutput({
        to: contract.tokenAddress,
        amount: 99_000n,
        token: {
          category: tokenCategory,
          amount: 0n,
          nft: { capability: 'mutable', commitment: redeemedCommitment },
        },
      });

    expect(() => tx.debug()).not.toThrow();
    await expect(tx.send()).resolves.toBeDefined();
  });

  it('spends a covenant with a dynamic-tail struct commitment', async () => {
    const artifact = compileString(`
      struct MemoPacket {
        byte tag;
        bytes2 nonce;
        bytes memo;
      }

      contract MemoVault() {
        function bumpNonce(MemoPacket expected) {
          MemoPacket current = MemoPacket.check(tx.inputs[this.activeInputIndex].nftCommitment);
          require(current.tag == 0xaa);
          MemoPacket next = current.with({ nonce: toPaddedBytes(int(current.nonce) + 1, 2) });
          require(next == expected);
          require(tx.outputs[0].nftCommitment == next);
        }
      }
    `);

    const provider = new MockNetworkProvider();
    const contract = new Contract(artifact, [], { provider });

    const tokenCategory = randomToken().category;
    const utxo = randomUtxo({
      satoshis: 100_000n,
      token: {
        category: tokenCategory,
        amount: 0n,
        nft: { capability: 'mutable', commitment: 'aa05001122334455667788' },
      },
    });
    provider.addUtxo(contract.tokenAddress, utxo);
    const [contractUtxo] = await contract.getUtxos();

    // nonce 5 (0x0500) -> 6 (0x0600), dynamic tail '1122334455667788' preserved verbatim
    const expectedNext = 'aa06001122334455667788';

    const tx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.bumpNonce(hexToBin(expectedNext)))
      .addOutput({
        to: contract.tokenAddress,
        amount: 99_000n,
        token: {
          category: tokenCategory,
          amount: 0n,
          nft: { capability: 'mutable', commitment: expectedNext },
        },
      });

    expect(() => tx.debug()).not.toThrow();
    await expect(tx.send()).resolves.toBeDefined();
  });

  it('rejects wrong-length unbounded bytes in LoanState.check(raw) cast and destructuring at runtime', async () => {
    const artifact = compileString(loanVaultSource);
    const provider = new MockNetworkProvider();
    const initialMarker = hexToBin('0100000000000000');
    const contract = new Contract(artifact, [initialMarker], { provider });
    const tokenCategory = randomToken().category;

    // 7-byte (too short) and 12-byte (too long) commitments must fail the automatic length guard
    for (const badCommitment of ['01e80300000000', '01e803000000000011223344']) {
      const utxoA = randomUtxo({
        satoshis: 100_000n,
        token: {
          category: tokenCategory,
          amount: 0n,
          nft: { capability: 'mutable', commitment: badCommitment },
        },
      });
      provider.addUtxo(contract.tokenAddress, utxoA);
      const [fetchedA] = (await contract.getUtxos()).filter((u) => u.txid === utxoA.txid);

      const badCastTx = new TransactionBuilder({ provider })
        .addInput(fetchedA, contract.unlock.repayWithUpdate(100n))
        .addOutput({
          to: contract.tokenAddress,
          amount: 99_000n,
          token: {
            category: tokenCategory,
            amount: 0n,
            nft: { capability: 'mutable', commitment: '0184030000000000' },
          },
        });
      expect(badCastTx).toFailRequireWith("Struct 'LoanState' requires exactly 8 bytes");

      const badDestructureTx = new TransactionBuilder({ provider })
        .addInput(fetchedA, contract.unlock.repayWithDestructuring(100n))
        .addOutput({
          to: contract.tokenAddress,
          amount: 99_000n,
          token: {
            category: tokenCategory,
            amount: 0n,
            nft: { capability: 'mutable', commitment: '0184030000000000' },
          },
        });
      expect(badDestructureTx).toFailRequireWith("Struct 'LoanState' requires exactly 8 bytes");
    }
  });

  it('rejects too-short dynamic-tail struct function parameters at runtime', async () => {
    const artifact = compileString(`
      struct Packet {
        byte kind;
        bytes4 seq;
        bytes payload;
      }

      contract PacketGate() {
        function accept(Packet incoming) {
          require(incoming.kind == 0xaa, "Wrong kind");
        }
      }
    `);

    const provider = new MockNetworkProvider();
    const contract = new Contract(artifact, [], { provider });

    const utxo = randomUtxo({ satoshis: 100_000n });
    provider.addUtxo(contract.address, utxo);
    const [contractUtxo] = await contract.getUtxos();

    // 1-byte argument (0xaa) has matching `kind` but is shorter than fixedSize (5) -> must fail!
    const shortTx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.accept(hexToBin('aa')))
      .addOutput({ to: contract.address, amount: 99_000n });

    expect(shortTx).toFailRequireWith("Struct 'Packet' requires at least 5 bytes");

    // 5-byte argument (empty dynamic tail) satisfies fixedSize (5) -> succeeds!
    const validTx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.accept(hexToBin('aa00000000')))
      .addOutput({ to: contract.address, amount: 99_000n });

    expect(() => validTx.debug()).not.toThrow();
    await expect(validTx.send()).resolves.toBeDefined();
  });

  it('retains require side effects in receiver when .with() replaces all fields', async () => {
    const artifact = compileString(`
      struct LoanState {
        byte id;
        bytes6 debt;
        byte redeemed;
      }

      function getValidatedLoan(LoanState s) returns (LoanState) {
        require(s.id == 0x01, "must be id 1");
        return s;
      }

      contract SideEffectCheck() {
        function replaceAll(LoanState loan) {
          LoanState next = getValidatedLoan(loan).with({
            id: 0x01,
            debt: 0x000000000000,
            redeemed: 0x01,
          });
          require(next.redeemed == 0x01);
        }
      }
    `);

    const provider = new MockNetworkProvider();
    const contract = new Contract(artifact, [], { provider });
    const utxo = randomUtxo({ satoshis: 100_000n });
    provider.addUtxo(contract.address, utxo);
    const [contractUtxo] = await contract.getUtxos();

    // Passing loan with id=0x02 MUST fail `must be id 1` even though .with() overwrites all 3 fields
    const failingTx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.replaceAll(hexToBin('0200000000000000')))
      .addOutput({ to: contract.address, amount: 99_000n });

    expect(failingTx).toFailRequireWith('must be id 1');

    // Passing loan with id=0x01 succeeds
    const validTx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.replaceAll(hexToBin('0100000000000000')))
      .addOutput({ to: contract.address, amount: 99_000n });

    expect(() => validTx.debug()).not.toThrow();
    await expect(validTx.send()).resolves.toBeDefined();
  });

  describe('length checks on pubkey, sig and datasig fields', () => {
    // The parameter is declared as `bytes`, so that the SDK accepts any length, like a malicious spender could
    const createTransaction = (type: string, newEntry: string, valueLength: number): TransactionBuilder => {
      const artifact = compileString(`
        struct Entry {
          ${type} value;
          byte flag;
          bytes memo;
        }

        contract Test() {
          function spend(bytes value, Entry old) {
            Entry entry = ${newEntry};
            require(entry.flag == old.flag);
          }
        }
      `);

      const provider = new MockNetworkProvider();
      const contract = new Contract(artifact, [], { provider });
      const utxo = provider.addUtxo(contract.address, randomUtxo({ satoshis: 100_000n }));
      const unlocker = contract.unlock.spend(new Uint8Array(valueLength).fill(1), new Uint8Array(100));

      return new TransactionBuilder({ provider })
        .addInput(utxo, unlocker)
        .addOutput({ to: contract.address, amount: 99_000n });
    };

    it.each([
      { type: 'pubkey', size: 33 },
      { type: 'sig', size: 65 },
      { type: 'datasig', size: 64 },
    ])('only accepts a $type of $size bytes', ({ type, size }) => {
      const message = `Field 'value' of struct 'Entry' requires exactly ${size} bytes`;
      const literal = `Entry({ value: ${type}(value), flag: old.flag, memo: old.memo })`;
      const update = `old.with({ value: ${type}(value) })`;

      [literal, update].forEach((newEntry) => {
        expect(() => createTransaction(type, newEntry, size).debug()).not.toThrow();
        expect(createTransaction(type, newEntry, size + 1)).toFailRequireWith(message);
        expect(createTransaction(type, newEntry, size - 1)).toFailRequireWith(message);
      });
    });

    it('does not let an oversized pubkey shift bytes into the next field of a fixed-size struct', () => {
      const artifact = compileString(`
        struct Keys {
          pubkey first;
          byte flag;
          pubkey second;
        }

        contract Test() {
          function spend(bytes first, bytes second) {
            Keys keys = Keys({ first: pubkey(first), flag: 0x00, second: pubkey(second) });
            require(keys.flag == 0x01);
          }
        }
      `);

      const provider = new MockNetworkProvider();
      const contract = new Contract(artifact, [], { provider });
      const utxo = provider.addUtxo(contract.address, randomUtxo({ satoshis: 100_000n }));

      // The total length is correct, but the last byte of `first` ends up in the position of `flag`
      const transaction = new TransactionBuilder({ provider })
        .addInput(utxo, contract.unlock.spend(new Uint8Array(34).fill(1), new Uint8Array(32)))
        .addOutput({ to: contract.address, amount: 99_000n });

      expect(transaction).toFailRequireWith("Field 'first' of struct 'Keys' requires exactly 33 bytes");
    });

    it.each([
      { name: 'copied from another struct', value: 'old.value' },
      { name: 'cast from bytes33', value: 'pubkey(key)' },
    ])('does not add a check for a value that is $name', ({ value }) => {
      const artifact = compileString(`
        struct Entry {
          pubkey value;
          byte flag;
        }

        contract Test() {
          function spend(Entry old, bytes33 key) {
            require(bytes(key) != bytes(old.value));
            Entry next = Entry({ value: ${value}, flag: 0x00 });
            require(tx.outputs[0].nftCommitment == next);
          }
        }
      `);

      expect(artifact.debug?.requires.map(({ message }) => message)).not.toContain(
        "Field 'value' of struct 'Entry' requires exactly 33 bytes",
      );
    });
  });
});
