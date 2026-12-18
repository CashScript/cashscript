/*   structs.test.ts
 *
 * - Valid struct contracts and their exact compiled artifacts are locked in by
 *   `valid-contract-files/struct_*.cash` and `generation/fixtures/valid-contract-files/struct_*.ts`
 *   (which also exercise AST round-trip consistency in `ast/AST.test.ts`).
 * - Compile errors and warnings are covered by the fixture files under `./compiler/<ErrorClass>/`
 *   and `./warnings/UnusedVariableWarning/`.
 * - This file tests behavioural invariants that fixture folders cannot express directly:
 *   byte-for-byte bytecode equality against hand-written `.split()`/`.with()`, `artifact.structs`
 *   schema filtering and serialization, cross-file imports, pinpoint source locations, `OP_BIN2NUM`
 *   emission, `enforceFunctionParameterTypes: false`, loop-header hoisting, and side-effect retention.
 */

import { asmToScript, calculateBytesize, formatArtifact } from '@cashscript/utils';
import { AssignTypeError, InvalidStructDefinitionError, RedefinitionError, TypeError } from '../src/index.js';
import { compileString } from '../src/internal.js';

const countOp = (bytecode: string, opcode: string): number =>
  [...bytecode.matchAll(new RegExp(`\\b${opcode}\\b`, 'g'))].length;

const bytecodeSize = (bytecode: string): number => calculateBytesize(asmToScript(bytecode));

describe('Packed Commitment Structs', () => {
  describe('Artifact structs metadata', () => {
    it('omits artifact.structs when no structs are defined', () => {
      const artifact = compileString(`
        contract Plain() {
          function spend() {
            require(true);
          }
        }
      `);

      expect(artifact.structs).toBeUndefined();
      expect('structs' in artifact).toBe(false);
    });

    it('emits accurate layout metadata for fixed-size structs (including pubkey, sig, datasig) and round-trips formatArtifact', () => {
      const artifact = compileString(`
        struct VaultState {
          byte version;
          bytes6 debt;
          pubkey owner;
          datasig oracleSig;
          sig authSig;
        }

        contract Vault(VaultState initial) {
          function check(VaultState next) {
            require(initial.version == next.version);
          }
        }
      `);

      expect(artifact.structs).toEqual([
        {
          name: 'VaultState',
          fields: [
            { name: 'version', type: 'bytes1', size: 1, offset: 0 },
            { name: 'debt', type: 'bytes6', size: 6, offset: 1 },
            { name: 'owner', type: 'pubkey', size: 33, offset: 7 },
            { name: 'oracleSig', type: 'datasig', size: 64, offset: 40 },
            { name: 'authSig', type: 'sig', size: 65, offset: 104 },
          ],
          fixedSize: 169,
          hasDynamicTail: false,
        },
      ]);

      expect(artifact.constructorInputs).toEqual([{ name: 'initial', type: 'bytes169', struct: 'VaultState' }]);
      expect(artifact.abi[0].inputs).toEqual([{ name: 'next', type: 'bytes169', struct: 'VaultState' }]);
      expect(artifact.bytecode).toContain('OP_SIZE a900 OP_EQUALVERIFY');

      const json = JSON.parse(formatArtifact(artifact, 'json'));
      expect(json.structs).toEqual(artifact.structs);
      expect(formatArtifact(artifact, 'ts')).toContain("name: 'VaultState'");
    });

    it('enforces minimum length on dynamic-tail struct parameters unless enforceFunctionParameterTypes is false', () => {
      const source = `
        struct Packet {
          byte kind;
          bytes4 sequence;
          bytes payload;
        }

        contract Receiver(Packet expected) {
          function accept(Packet incoming) {
            require(incoming.kind == expected.kind);
            require(incoming.payload == expected.payload);
          }
        }
      `;

      const checked = compileString(source);
      expect(checked.structs).toEqual([
        {
          name: 'Packet',
          fields: [
            { name: 'kind', type: 'bytes1', size: 1, offset: 0 },
            { name: 'sequence', type: 'bytes4', size: 4, offset: 1 },
            { name: 'payload', type: 'bytes', offset: 5 },
          ],
          fixedSize: 5,
          hasDynamicTail: true,
        },
      ]);
      expect(checked.constructorInputs).toEqual([{ name: 'expected', type: 'bytes', struct: 'Packet' }]);
      expect(checked.abi[0].inputs).toEqual([{ name: 'incoming', type: 'bytes', struct: 'Packet' }]);
      expect(checked.bytecode).toContain('OP_SIZE OP_NIP OP_5 OP_GREATERTHANOREQUAL OP_VERIFY');

      const unchecked = compileString(source, { enforceFunctionParameterTypes: false });
      expect(unchecked.bytecode).not.toContain('OP_SIZE');
    });

    it('includes used imported structs and omits unused imported structs from artifact.structs', () => {
      const artifact = compileString(
        `
          import "./types.cash";

          contract Test() {
            function spend(UsedState s) {
              require(s.id == 0x01);
            }
          }
        `,
        {
          files: {
            './types.cash': `
              struct UsedState {
                byte id;
                bytes4 amount;
              }

              struct UnusedState {
                bytes8 tag;
              }
            `,
          },
        },
      );

      expect(artifact.structs).toEqual([
        {
          name: 'UsedState',
          fields: [
            { name: 'id', type: 'bytes1', size: 1, offset: 0 },
            { name: 'amount', type: 'bytes4', size: 4, offset: 1 },
          ],
          fixedSize: 5,
          hasDynamicTail: false,
        },
      ]);
    });
  });

  describe('Core struct semantics & compatibility', () => {
    it('constructs named literals in any field order into canonical declaration order', () => {
      const canonical = compileString(`
        struct LoanState {
          byte id;
          bytes6 debt;
          byte redeemed;
        }

        contract Test() {
          function spend(byte id, bytes6 debt, byte redeemed) {
            LoanState s = LoanState({ id: id, debt: debt, redeemed: redeemed });
            require(tx.outputs[0].nftCommitment == s);
          }
        }
      `);

      const reordered = compileString(`
        struct LoanState {
          byte id;
          bytes6 debt;
          byte redeemed;
        }

        contract Test() {
          function spend(byte id, bytes6 debt, byte redeemed) {
            LoanState s = LoanState({ redeemed: redeemed, id: id, debt: debt, });
            require(tx.outputs[0].nftCommitment == s);
          }
        }
      `);

      expect(reordered.bytecode).toEqual(canonical.bytecode);
    });

    it('supports single-field structs with zero extra opcodes', () => {
      const withStruct = compileString(`
        struct Wrapper {
          bytes8 val;
        }

        contract Test() {
          function spend(bytes8 v) {
            Wrapper w = Wrapper({ val: v });
            Wrapper w2 = w.with({ val: w.val });
            Wrapper { val } = w2;
            require(val == 0x0000000000000001);
          }
        }
      `);

      const manual = compileString(`
        contract Test() {
          function spend(bytes8 v) {
            require(v == 0x0000000000000001);
          }
        }
      `);

      expect(withStruct.bytecode).toEqual(manual.bytecode);
    });

    it('supports struct fields named after transaction introspection members (e.g. value, lockingBytecode)', () => {
      const artifact = compileString(`
        struct Order {
          bytes8 value;
          bytes32 lockingBytecode;
        }

        contract Market() {
          function fill(Order o) {
            require(int(o.value) == tx.outputs[0].value);
            Order { value, lockingBytecode } = o;
            Order updated = o.with({ value: toPaddedBytes(int(value) + 1, 8) });
            require(sha256(updated) != lockingBytecode);
          }
        }
      `);

      expect(artifact.structs?.[0].fields.map((f) => f.name)).toEqual(['value', 'lockingBytecode']);
    });

    it('keeps "with" usable as a regular variable identifier (backward compatibility)', () => {
      const artifact = compileString(`
        contract Compat() {
          function spend(int with) {
            require(with == 42);
          }
        }
      `);

      expect(artifact.abi[0].inputs).toEqual([{ name: 'with', type: 'int' }]);
    });

    it('supports structs in global functions, constants, loops, branches, and reassignments', () => {
      const artifact = compileString(`
        byte constant STATUS_ACTIVE = 0x01;

        struct LoanState {
          byte id;
          bytes6 debt;
          byte redeemed;
        }

        function addDebt(LoanState s, int delta) returns (LoanState) {
          return s.with({ debt: toPaddedBytes(int(s.debt) + delta, 6) });
        }

        contract LoopLoan() {
          function accrue(LoanState initial, int steps) {
            LoanState cur = LoanState({ id: STATUS_ACTIVE, debt: initial.debt, redeemed: 0x00 });
            for (int i = 0; i < steps; i++) {
              cur = addDebt(cur, 10);
            }
            require(cur.length == 8);
            require(tx.outputs[0].nftCommitment == cur);
          }
        }
      `);

      expect(artifact.bytecode.length).toBeGreaterThan(0);
    });
  });

  describe('Minimal-slice .with() lowering', () => {
    it('updates only the first field with a single OP_SPLIT OP_NIP (skips prefix)', () => {
      const withStruct = compileString(`
        struct LoanState {
          byte id;
          bytes6 debt;
          byte redeemed;
        }

        contract Test() {
          function spend(LoanState loan, byte newId) {
            require(tx.outputs[0].nftCommitment == loan.with({ id: newId }));
          }
        }
      `);

      const manual = compileString(`
        contract Test() {
          function spend(bytes8 loan, byte newId) {
            require(tx.outputs[0].nftCommitment == newId + loan.split(1)[1]);
          }
        }
      `);

      expect(withStruct.bytecode).toEqual(manual.bytecode);
      expect(countOp(withStruct.bytecode, 'OP_SPLIT')).toBe(1);
    });

    it('updates only the last field with a single OP_SPLIT OP_DROP (skips suffix)', () => {
      const withStruct = compileString(`
        struct LoanState {
          byte id;
          bytes6 debt;
          byte redeemed;
        }

        contract Test() {
          function spend(LoanState loan, byte newRedeemed) {
            require(tx.outputs[0].nftCommitment == loan.with({ redeemed: newRedeemed }));
          }
        }
      `);

      const manual = compileString(`
        contract Test() {
          function spend(bytes8 loan, byte newRedeemed) {
            require(tx.outputs[0].nftCommitment == loan.split(7)[0] + newRedeemed);
          }
        }
      `);

      expect(withStruct.bytecode).toEqual(manual.bytecode);
      expect(countOp(withStruct.bytecode, 'OP_SPLIT')).toBe(1);
    });

    it('updates only a middle field with prefix + newVal + suffix', () => {
      const withStruct = compileString(`
        struct LoanState {
          byte id;
          bytes6 debt;
          byte redeemed;
        }

        contract Test() {
          function spend(LoanState loan, bytes6 newDebt) {
            require(tx.outputs[0].nftCommitment == loan.with({ debt: newDebt }));
          }
        }
      `);

      const manual = compileString(`
        contract Test() {
          function spend(bytes8 loan, bytes6 newDebt) {
            require(tx.outputs[0].nftCommitment == loan.split(1)[0] + newDebt + loan.split(7)[1]);
          }
        }
      `);

      expect(withStruct.bytecode).toEqual(manual.bytecode);
      expect(countOp(withStruct.bytecode, 'OP_SPLIT')).toBe(2);
    });

    it('updates all fields using pure concatenation with zero OP_SPLITs', () => {
      const withStruct = compileString(`
        struct LoanState {
          byte id;
          bytes6 debt;
          byte redeemed;
        }

        contract Test() {
          function spend(LoanState loan, byte a, bytes6 b, byte c) {
            require(tx.outputs[0].nftCommitment == loan.with({ id: a, debt: b, redeemed: c }));
          }
        }
      `);

      expect(countOp(withStruct.bytecode, 'OP_SPLIT')).toBe(0);
      expect(countOp(withStruct.bytecode, 'OP_CAT')).toBe(2);
    });

    it('hoists non-identifier receiver expressions so introspection is evaluated only once', () => {
      const artifact = compileString(`
        struct LoanState {
          byte id;
          bytes6 debt;
          byte redeemed;
        }

        contract Test() {
          function spend(bytes6 newDebt) {
            require(tx.outputs[0].nftCommitment == LoanState(tx.inputs[0].nftCommitment).with({ debt: newDebt }));
          }
        }
      `);

      expect(countOp(artifact.bytecode, 'OP_UTXOTOKENCOMMITMENT')).toBe(1);
      expect(countOp(artifact.bytecode, 'OP_SPLIT')).toBe(2);
    });

    it('preserves variable-length dynamic tail when updating a middle field', () => {
      const withStruct = compileString(`
        struct Packet {
          byte kind;
          bytes4 seq;
          bytes payload;
        }

        contract Test() {
          function spend(Packet p, bytes4 nextSeq) {
            require(tx.outputs[0].nftCommitment == p.with({ seq: nextSeq }));
          }
        }
      `);

      const manual = compileString(`
        contract Test() {
          function spend(bytes p, bytes4 nextSeq) {
            require(p.length >= 5);
            require(tx.outputs[0].nftCommitment == p.split(1)[0] + nextSeq + p.split(5)[1]);
          }
        }
      `);

      expect(withStruct.bytecode).toEqual(manual.bytecode);
    });
  });

  describe('Byte-for-byte zero-overhead verification', () => {
    it('matches hand-written sequential .split() bytecode byte-for-byte with 0 extra ops when statically sized', () => {
      const withStruct = compileString(`
        struct LoanState {
          byte id;
          bytes6 debt;
          byte redeemed;
        }

        contract LoanCovenant() {
          function repay(int payment) {
            bytes raw = tx.inputs[0].nftCommitment;
            require(raw.length == 8);
            LoanState { id, debt, redeemed } = raw;
            int newDebt = int(debt) - payment;
            require(newDebt >= 0);
            LoanState next = LoanState({
              id: id,
              debt: toPaddedBytes(newDebt, 6),
              redeemed: redeemed,
            });
            require(tx.outputs[0].nftCommitment == next);
          }
        }
      `);

      const manual = compileString(`
        contract LoanCovenant() {
          function repay(int payment) {
            bytes raw = tx.inputs[0].nftCommitment;
            require(raw.length == 8);
            byte id, bytes rest = raw.split(1);
            bytes6 debt, bytes redeemed = rest.split(6);
            int newDebt = int(debt) - payment;
            require(newDebt >= 0);
            bytes next = id + toPaddedBytes(newDebt, 6) + redeemed;
            require(tx.outputs[0].nftCommitment == next);
          }
        }
      `);

      expect(withStruct.bytecode).toEqual(manual.bytecode);
      expect(bytecodeSize(withStruct.bytecode)).toEqual(bytecodeSize(manual.bytecode));
    });

    it('emits automatic runtime length check on unbounded bytes destructuring matching manual length guard byte-for-byte', () => {
      const withStruct = compileString(`
        struct LoanState {
          byte id;
          bytes6 debt;
          byte redeemed;
        }

        contract LoanCovenant() {
          function repay(int payment) {
            LoanState { id, debt, redeemed } = tx.inputs[0].nftCommitment;
            int newDebt = int(debt) - payment;
            require(newDebt >= 0);
            LoanState next = LoanState({
              id: id,
              debt: toPaddedBytes(newDebt, 6),
              redeemed: redeemed,
            });
            require(tx.outputs[0].nftCommitment == next);
          }
        }
      `);

      const manual = compileString(`
        contract LoanCovenant() {
          function repay(int payment) {
            bytes raw = tx.inputs[0].nftCommitment;
            require(raw.length == 8);
            byte id, bytes rest = raw.split(1);
            bytes6 debt, bytes redeemed = rest.split(6);
            int newDebt = int(debt) - payment;
            require(newDebt >= 0);
            bytes next = id + toPaddedBytes(newDebt, 6) + redeemed;
            require(tx.outputs[0].nftCommitment == next);
          }
        }
      `);

      expect(withStruct.bytecode).toEqual(manual.bytecode);
      expect(withStruct.bytecode).toContain('OP_SIZE OP_8 OP_NUMEQUALVERIFY');

      // unsafe_bytes8 opts out of runtime length check with 0 extra opcodes
      const uncheckedCast = compileString(`
        struct LoanState {
          byte id;
          bytes6 debt;
          byte redeemed;
        }

        contract Test() {
          function spend() {
            LoanState loan = LoanState(unsafe_bytes8(tx.inputs[0].nftCommitment));
            require(loan.id == 0x01);
          }
        }
      `);
      expect(uncheckedCast.bytecode).not.toContain('OP_SIZE');
    });

    it('stops destructuring early without slicing unreferenced trailing fields (with >= fixedSize guard on unbounded bytes)', () => {
      const withStruct = compileString(`
        struct BigState {
          byte id;
          bytes6 debt;
          byte redeemed;
          bytes32 extraHash;
          bytes tail;
        }

        contract Test() {
          function check() {
            BigState { id, debt } = tx.inputs[0].nftCommitment;
            require(id == 0x01);
            require(int(debt) > 0);
          }
        }
      `);

      const manual = compileString(`
        contract Test() {
          function check() {
            bytes raw = tx.inputs[0].nftCommitment;
            require(raw.length >= 40);
            byte id, bytes rest = raw.split(1);
            bytes6 debt = rest.split(6)[0];
            require(id == 0x01);
            require(int(debt) > 0);
          }
        }
      `);

      expect(withStruct.bytecode).toEqual(manual.bytecode);
      expect(countOp(withStruct.bytecode, 'OP_SPLIT')).toBe(2);
    });

    it('skips middle fields cleanly in destructuring and handles out-of-order bindings identically', () => {
      const ordered = compileString(`
        struct LoanState {
          byte id;
          bytes6 debt;
          byte redeemed;
        }

        contract Test() {
          function check() {
            LoanState { id, redeemed } = unsafe_bytes8(tx.inputs[0].nftCommitment);
            require(id == 0x01);
            require(redeemed == 0x00);
          }
        }
      `);

      const reversed = compileString(`
        struct LoanState {
          byte id;
          bytes6 debt;
          byte redeemed;
        }

        contract Test() {
          function check() {
            LoanState { redeemed, id } = unsafe_bytes8(tx.inputs[0].nftCommitment);
            require(id == 0x01);
            require(redeemed == 0x00);
          }
        }
      `);

      const manual = compileString(`
        contract Test() {
          function check() {
            byte id, bytes rest = tx.inputs[0].nftCommitment.split(1);
            bytes redeemed = rest.split(6)[1];
            require(id == 0x01);
            require(redeemed == 0x00);
          }
        }
      `);

      expect(ordered.bytecode).toEqual(manual.bytecode);
      expect(reversed.bytecode).toEqual(manual.bytecode);
    });

    it('silences UnusedVariableWarning when destructured binding is marked unused', () => {
      const warnings: unknown[] = [];
      compileString(
        `
          struct Pair {
            byte a;
            bytes4 b;
          }

          contract Test() {
            function spend(Pair p) {
              Pair { unused a, b } = p;
              require(b == 0x01020304);
            }
          }
        `,
        { warningListener: (w) => warnings.push(w) },
      );

      expect(warnings).toHaveLength(0);
    });
  });

  describe('Source maps & pinpoint error locations', () => {
    it('preserves exact line number and message on require statements referencing struct fields', () => {
      const artifact = compileString(`struct LoanState {
  byte id;
  bytes6 debt;
  byte redeemed;
}

contract LoanCheck() {
  function verify(LoanState loan) {
    require(loan.id == 0x01, "bad id");
    require(int(loan.debt) >= 100, "bad debt");
  }
}`);

      expect(artifact.debug?.requires).toEqual([
        expect.objectContaining({ line: 9, message: 'bad id' }),
        expect.objectContaining({ line: 10, message: 'bad debt' }),
      ]);
    });

    it('reports pinpoint field locations for invalid struct literal and .with() fields', () => {
      expect(() =>
        compileString(`struct LoanState {
  byte id;
  bytes6 debt;
}
contract Test() {
  function spend() {
    LoanState s = LoanState({
      id: 0x01,
      extra: 0x02,
      debt: 0x000000000001
    });
    require(s.id == 0x01);
  }
}`),
      ).toThrow(/Unknown field 'extra'.*Line 9/);

      expect(() =>
        compileString(`struct LoanState {
  byte id;
  bytes6 debt;
}
contract Test() {
  function spend(LoanState s) {
    LoanState u = s.with({
      id: 0x01,
      nope: 0x02
    });
    require(u.id == 0x01);
  }
}`),
      ).toThrow(/Unknown field 'nope'.*Line 9/);
    });
  });

  describe('Soundness & edge-case regressions', () => {
    it('emits OP_BIN2NUM when casting reverse, bitwise, and 1-field pubkey structs to int', () => {
      const header = `
        struct LoanState {
          byte id;
          bytes6 debt;
          byte redeemed;
        }
        struct PubBox {
          pubkey pk;
        }
      `;

      const revCast = compileString(`
        ${header}
        contract Test() {
          function spend(LoanState loan) {
            require(int(loan.reverse()) > 0);
          }
        }
      `);
      expect(revCast.bytecode).toContain('OP_BIN2NUM');

      const bitCast = compileString(`
        ${header}
        contract Test() {
          function spend(LoanState loan, bytes8 mask) {
            require(int(loan & mask) > 0);
          }
        }
      `);
      expect(bitCast.bytecode).toContain('OP_BIN2NUM');

      const pubBoxCast = compileString(`
        ${header}
        contract Test() {
          function spend(pubkey pk) {
            require(int(PubBox({ pk: pk })) > 0);
          }
        }
      `);
      expect(pubBoxCast.bytecode).toContain('OP_BIN2NUM');

      const pubBoxWithCast = compileString(`
        ${header}
        contract Test() {
          function spend(PubBox box, pubkey pk2) {
            require(int(box.with({ pk: pk2 })) > 0);
          }
        }
      `);
      expect(pubBoxWithCast.bytecode).toContain('OP_BIN2NUM');
    });

    it('deep-clones InstantiationNode and ArrayNode safely when .with() slices inside loop headers', () => {
      const withInstantiation = compileString(`
        struct P2PKHScript {
          bytes3 prefix;
          bytes20 hash;
          bytes2 suffix;
        }

        contract Test() {
          function spend(bytes20 pkh, bytes20 replacement) {
            int i = 0;
            for (
              P2PKHScript s = P2PKHScript(new LockingBytecodeP2PKH(pkh)).with({ hash: replacement });
              i < 1 && P2PKHScript(new LockingBytecodeP2PKH(pkh)).with({ hash: replacement }) == s;
              i++
            ) {
              require(s.hash == replacement);
            }
            require(i == 1);
          }
        }
      `);
      expect(withInstantiation.bytecode.length).toBeGreaterThan(0);

      const withNullDataArray = compileString(`
        struct NullDataView {
          byte opReturn;
          bytes2 chunkA;
          bytes rest;
        }

        contract Test() {
          function spend(byte a, byte b, bytes2 replacement) {
            int i = 0;
            while (
              i < 1 &&
              NullDataView(unsafe_bytes5(new LockingBytecodeNullData([a, b]))).with({ chunkA: replacement }).length > 0
            ) {
              i++;
            }
            require(i == 1);
          }
        }
      `);
      expect(withNullDataArray.bytecode.length).toBeGreaterThan(0);
    });

    it('preserves side effects (require checks) in receiver when .with() replaces all fields', () => {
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

        contract Test() {
          function spend(LoanState loan, byte a, bytes6 b, byte c) {
            LoanState next = getValidatedLoan(loan).with({ id: a, debt: b, redeemed: c });
            require(tx.outputs[0].nftCommitment == next);
          }
        }
      `);

      expect(artifact.debug?.requires).toContainEqual(expect.objectContaining({ message: 'must be id 1' }));
      expect(artifact.bytecode).toContain('OP_EQUALVERIFY');
    });

    it('rejects remaining type & naming edge cases (reserved members, bool/string fields, ~ / << widening, wrong-size bytes destructuring)', () => {
      for (const reserved of ['reverse', 'split', 'slice', 'with']) {
        expect(() =>
          compileString(`
            struct Bad { byte ${reserved}; }
            contract Test() { function spend() { require(true); } }
          `),
        ).toThrow(InvalidStructDefinitionError);
      }

      for (const badType of ['bool', 'string']) {
        expect(() =>
          compileString(`
            struct BadField { ${badType} x; }
            contract Test() { function spend() { require(true); } }
          `),
        ).toThrow(InvalidStructDefinitionError);
      }

      expect(() =>
        compileString(`
          struct Foo { byte a; }
          function Foo() { require(true); }
          contract Test() { function spend() { require(true); } }
        `),
      ).toThrow(RedefinitionError);

      expect(() =>
        compileString(`
          struct LoanState { byte id; bytes6 debt; byte redeemed; }
          contract Test() {
            function spend(LoanState loan) {
              LoanState inv = ~loan;
              require(inv.id == 0x01);
            }
          }
        `),
      ).toThrow(AssignTypeError);

      expect(() =>
        compileString(`
          struct LoanState { byte id; bytes6 debt; byte redeemed; }
          contract Test() {
            function spend(LoanState loan) {
              LoanState shifted = loan << 1;
              require(shifted.id == 0x01);
            }
          }
        `),
      ).toThrow(AssignTypeError);

      expect(() =>
        compileString(`
          struct LoanState { byte id; bytes6 debt; }
          contract Test() {
            function spend(bytes4 small) {
              LoanState { id } = small;
              require(id == 0x01);
            }
          }
        `),
      ).toThrow(TypeError);
    });
  });
});
