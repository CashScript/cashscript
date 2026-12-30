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

import {
  bigIntToVmNumber,
  createVirtualMachineBch2026,
  hexToBin,
  sha256,
  type Output as LibauthOutput,
  type Transaction,
} from '@bitauth/libauth';
import { asmToScript, calculateBytesize, formatArtifact, Op, scriptToBytecode, type Artifact } from '@cashscript/utils';
import {
  AssignTypeError,
  CastTypeError,
  InvalidStructDefinitionError,
  InvalidStructOperationError,
  RedefinitionError,
  TypeError,
  UndefinedReferenceError,
} from '../src/index.js';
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
            require(tx.outputs[0].nftCommitment == LoanState.check(tx.inputs[0].nftCommitment).with({ debt: newDebt }));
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

    it('emits explicit runtime length check on LoanState.check() destructuring matching manual length guard byte-for-byte', () => {
      const withStruct = compileString(`
        struct LoanState {
          byte id;
          bytes6 debt;
          byte redeemed;
        }

        contract LoanCovenant() {
          function repay(int payment) {
            LoanState { id, debt, redeemed } = LoanState.check(tx.inputs[0].nftCommitment);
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

    it('stops destructuring early without slicing unreferenced trailing fields (with >= fixedSize guard on BigState.check())', () => {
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
            BigState { id, debt } = BigState.check(tx.inputs[0].nftCommitment);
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

    it('rejects non-pure .with() receiver evaluated multiple times inside a loop header', () => {
      const loopHeaderWithCall = `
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
          function spend(LoanState loan, bytes6 newDebt) {
            int i = 0;
            while (i < 1 && getValidatedLoan(loan).with({ debt: newDebt }).length > 0) {
              i++;
            }
            require(i == 1);
          }
        }
      `;
      expect(() => compileString(loopHeaderWithCall)).toThrow(InvalidStructOperationError);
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

  describe('StructName.unsafe escape hatch', () => {
    it('lowers StructName.unsafe with zero OP_SIZE checks for both fixed-size and dynamic-tail structs', () => {
      const fixedUnsafe = compileString(`
        struct LoanState {
          byte id;
          bytes6 debt;
          byte redeemed;
        }

        contract Test() {
          function spend() {
            LoanState { id, debt } = LoanState.unsafe(tx.inputs[0].nftCommitment);
            require(id == 0x01);
            require(int(debt) > 0);
          }
        }
      `);

      const fixedManual = compileString(`
        contract Test() {
          function spend() {
            byte id, bytes rest = tx.inputs[0].nftCommitment.split(1);
            bytes6 debt = rest.split(6)[0];
            require(id == 0x01);
            require(int(debt) > 0);
          }
        }
      `);

      expect(fixedUnsafe.bytecode).toEqual(fixedManual.bytecode);
      expect(fixedUnsafe.bytecode).not.toContain('OP_SIZE');

      const dynamicUnsafe = compileString(`
        struct Packet {
          byte kind;
          bytes4 seq;
          bytes payload;
        }

        contract Test() {
          function spend() {
            Packet { kind, payload } = Packet.unsafe(tx.inputs[0].nftCommitment);
            require(kind == 0xaa);
            require(payload.length > 0);
          }
        }
      `);

      const dynamicManual = compileString(`
        contract Test() {
          function spend() {
            byte kind, bytes rest = tx.inputs[0].nftCommitment.split(1);
            bytes payload = rest.split(4)[1];
            require(kind == 0xaa);
            require(payload.length > 0);
          }
        }
      `);

      expect(dynamicUnsafe.bytecode).toEqual(dynamicManual.bytecode);
      // Only payload.length emits OP_SIZE; no runtime length check on input commitment
      expect(countOp(dynamicUnsafe.bytecode, 'OP_SIZE')).toBe(1);
    });

    it('accepts bytes, bytesN, and other structs, works in loop headers, and rejects legacy unsafe_StructName alias', () => {
      const valid = compileString(`
        struct BoxA { bytes4 x; bytes4 y; }
        struct BoxB { bytes8 raw; }

        contract Test() {
          function spend(bytes dyn, bytes8 fixed, BoxB other) {
            BoxA a1 = BoxA.unsafe(dyn);
            BoxA a2 = BoxA.unsafe(fixed);
            BoxA a3 = BoxA.unsafe(other);
            int i = 0;
            while (i < 1 && BoxA.unsafe(dyn).x == a1.x) {
              i++;
            }
            require(a1.x == a2.x);
            require(a3.y == a2.y);
          }
        }
      `);
      expect(valid.bytecode.length).toBeGreaterThan(0);

      // Regular function named `unsafe_BoxA` is just a normal function; legacy `unsafe_BoxA` alias is removed
      const shadowed = compileString(`
        struct BoxA { bytes4 x; }

        function unsafe_BoxA(int n) returns (int) {
          return n + 1;
        }

        contract Test() {
          function spend(int n) {
            require(unsafe_BoxA(n) == 42);
          }
        }
      `);
      expect(shadowed.bytecode.length).toBeGreaterThan(0);

      expect(() =>
        compileString(`
          struct BoxA { bytes4 x; }
          contract Test() {
            function spend(bytes raw) {
              BoxA a = unsafe_BoxA(raw);
              require(a.x == 0x00000000);
            }
          }
        `),
      ).toThrow(UndefinedReferenceError);

      // Rejects non-bytes arguments and wrong arity
      expect(() =>
        compileString(`
          struct BoxA { bytes4 x; }
          contract Test() {
            function spend(int n) {
              BoxA a = BoxA.unsafe(n);
              require(a.x == 0x00000000);
            }
          }
        `),
      ).toThrow(CastTypeError);

      expect(() =>
        compileString(`
          struct BoxA { bytes4 x; }
          contract Test() {
            function spend(bytes a, bytes b) {
              BoxA x = BoxA.unsafe(a, b);
              require(x.x == 0x00000000);
            }
          }
        `),
      ).toThrow(InvalidStructOperationError);

      expect(() =>
        compileString(`
          contract Test() {
            function spend(bytes raw) {
              bytes x = MissingStruct.unsafe(raw);
              require(x.length == 0);
            }
          }
        `),
      ).toThrow(UndefinedReferenceError);
    });
  });

  describe('Nested structs', () => {
    it('supports fixed-size nested structs, forward references, chained access, nested .with(), and artifact metadata', () => {
      const source = `
        // Forward reference: Outer declared before Inner
        struct Outer {
          Inner cfg;
          bytes4 nonce;
        }

        struct Inner {
          bytes2 minRate;
          bytes2 maxRate;
          byte flag;
        }

        contract NestedVault() {
          function update(Outer cur, bytes2 nextMin) {
            require(cur.cfg.minRate != nextMin);
            Outer next = cur.with({ cfg: cur.cfg.with({ minRate: nextMin }) });
            Outer { cfg, nonce } = next;
            Inner { minRate, maxRate, flag } = cfg;
            Outer rebuilt = Outer({ cfg: Inner({ minRate: minRate, maxRate: maxRate, flag: flag }), nonce: nonce });
            require(tx.outputs[0].nftCommitment == rebuilt);
          }
        }
      `;

      const artifact = compileString(source);

      expect(artifact.structs).toEqual([
        {
          name: 'Outer',
          fields: [
            { name: 'cfg', type: 'bytes5', struct: 'Inner', size: 5, offset: 0 },
            { name: 'nonce', type: 'bytes4', size: 4, offset: 5 },
          ],
          fixedSize: 9,
          hasDynamicTail: false,
        },
        {
          name: 'Inner',
          fields: [
            { name: 'minRate', type: 'bytes2', size: 2, offset: 0 },
            { name: 'maxRate', type: 'bytes2', size: 2, offset: 2 },
            { name: 'flag', type: 'bytes1', size: 1, offset: 4 },
          ],
          fixedSize: 5,
          hasDynamicTail: false,
        },
      ]);
      expect(artifact.abi[0].inputs[0]).toEqual({ name: 'cur', type: 'bytes9', struct: 'Outer' });
    });

    it('supports dynamic-tail nested structs as the final field and propagates fixedSize', () => {
      const artifact = compileString(`
        struct InnerPacket {
          byte kind;
          bytes body;
        }

        struct Envelope {
          bytes4 seq;
          InnerPacket packet;
        }

        contract Gate() {
          function accept(Envelope env) {
            require(env.packet.kind == 0x01);
            require(env.packet.body.length >= 0);
          }
        }
      `);

      expect(artifact.structs).toEqual([
        {
          name: 'InnerPacket',
          fields: [
            { name: 'kind', type: 'bytes1', size: 1, offset: 0 },
            { name: 'body', type: 'bytes', offset: 1 },
          ],
          fixedSize: 1,
          hasDynamicTail: true,
        },
        {
          name: 'Envelope',
          fields: [
            { name: 'seq', type: 'bytes4', size: 4, offset: 0 },
            { name: 'packet', type: 'bytes', struct: 'InnerPacket', offset: 4 },
          ],
          fixedSize: 5,
          hasDynamicTail: true,
        },
      ]);
      expect(artifact.bytecode).toContain('OP_SIZE OP_5 OP_GREATERTHANOREQUAL OP_VERIFY');
    });

    it('transitively includes imported nested structs when outer struct is used, and omits both when unused', () => {
      const files = {
        './nested.cash': `
          struct Leaf { byte tag; }
          struct Branch { Leaf leaf; bytes2 val; }
          struct UnusedLeaf { byte z; }
          struct UnusedBranch { UnusedLeaf leaf; }
        `,
      };

      const artifact = compileString(
        `
          import "./nested.cash";
          contract C() {
            function spend(Branch b) {
              require(b.leaf.tag == 0x01);
            }
          }
        `,
        { files },
      );

      expect(artifact.structs?.map((s) => s.name)).toEqual(['Leaf', 'Branch']);
    });

    it('rejects direct and indirect circular struct dependencies and non-final dynamic nested structs', () => {
      expect(() =>
        compileString(`
          struct SelfLoop { SelfLoop next; }
          contract C() { function f() { require(true); } }
        `),
      ).toThrow(InvalidStructDefinitionError);

      expect(() =>
        compileString(`
          struct A { B b; }
          struct B { C c; }
          struct C { A a; }
          contract Test() { function f() { require(true); } }
        `),
      ).toThrow(/Circular struct definition detected: A -> B -> C -> A/);

      expect(() =>
        compileString(`
          struct Dyn { byte a; bytes rest; }
          struct Bad { Dyn d; byte after; }
          contract Test() { function f() { require(true); } }
        `),
      ).toThrow(InvalidStructDefinitionError);
    });
  });

  describe('Fixed-width signed integer struct fields (int8..int64)', () => {
    it('emits identical bytecode to manual int()/toPaddedBytes() and emits bit-width intN artifact metadata', () => {
      const withIntStruct = compileString(`
        struct LoanState {
          byte id;
          int48 debt;
          int8 delta;
        }

        contract LoanCovenant() {
          function repay(int payment) {
            LoanState loan = LoanState.unsafe(tx.inputs[0].nftCommitment);
            int nextDebt = loan.debt - payment + loan.delta;
            require(nextDebt >= 0);
            LoanState updated = loan.with({ debt: nextDebt });
            require(tx.outputs[0].nftCommitment == updated);
          }
        }
      `);

      const manual = compileString(`
        contract LoanCovenant() {
          function repay(int payment) {
            bytes8 loan = unsafe_bytes8(tx.inputs[0].nftCommitment);
            int nextDebt = int(loan.slice(1, 7)) - payment + int(loan.split(7)[1]);
            require(nextDebt >= 0);
            bytes8 updated = loan.split(1)[0] + toPaddedBytes(nextDebt, 6) + loan.split(7)[1];
            require(tx.outputs[0].nftCommitment == updated);
          }
        }
      `);

      expect(withIntStruct.bytecode).toEqual(manual.bytecode);
      expect(withIntStruct.structs).toEqual([
        {
          name: 'LoanState',
          fields: [
            { name: 'id', type: 'bytes1', size: 1, offset: 0 },
            { name: 'debt', type: 'int48', size: 6, offset: 1 },
            { name: 'delta', type: 'int8', size: 1, offset: 7 },
          ],
          fixedSize: 8,
          hasDynamicTail: false,
        },
      ]);
    });

    it('supports all int8..int64 widths across literals, field reads, .with(), and destructuring', () => {
      const source = `
        struct AllWidths {
          int8 a;
          int16 b;
          int24 c;
          int32 d;
          int40 e;
          int48 f;
          int56 g;
          int64 h;
        }

        contract IntVault() {
          function check(AllWidths w, int delta) {
            AllWidths { a, b, g, h } = w;
            int sum = a + b + w.c + w.d + w.e + w.f + g + h + delta;
            AllWidths rebuilt = AllWidths({
              a: a,
              b: b,
              c: w.c,
              d: w.d,
              e: w.e,
              f: w.f,
              g: g,
              h: sum,
            });
            AllWidths tweaked = rebuilt.with({ a: -1, h: sum - 1 });
            require(tweaked.a == -1);
            require(tweaked.h == sum - 1);
          }
        }
      `;

      const stock = compileString(source);

      expect(stock.structs?.[0].fixedSize).toBe(36);
      expect(stock.structs?.[0].fields.map((f) => `${f.type}@${f.offset}`)).toEqual([
        'int8@0',
        'int16@1',
        'int24@3',
        'int32@6',
        'int40@10',
        'int48@15',
        'int56@21',
        'int64@28',
      ]);
    });

    it('rejects int8..int64 outside structs, invalid widths (int0/int4/int128), struct named int32, and bytes assigned to intN fields', () => {
      expect(() =>
        compileString(`
          contract Test() {
            function spend(int64 x) {
              require(x > 0);
            }
          }
        `),
      ).toThrow(UndefinedReferenceError);

      for (const badWidth of ['int0', 'int1', 'int4', 'int9', 'int72', 'int128', 'uint1', 'uint4', 'uint128']) {
        expect(() =>
          compileString(`
            struct Bad { ${badWidth} x; }
            contract Test() { function spend() { require(true); } }
          `),
        ).toThrow(InvalidStructDefinitionError);
      }

      expect(() =>
        compileString(`
          struct int32 { bytes4 x; }
          contract Test() { function spend() { require(true); } }
        `),
      ).toThrow(InvalidStructDefinitionError);

      expect(() =>
        compileString(`
          struct Box { int32 x; }
          contract Test() {
            function spend(bytes4 raw) {
              Box b = Box({ x: raw });
              require(b.x == 0);
            }
          }
        `),
      ).toThrow(TypeError);
    });
  });

  describe('Post-DCE imported struct filtering', () => {
    it('omits imported structs referenced only by unreachable dead global functions', () => {
      const files = {
        './lib.cash': `
          struct UsedStruct { byte id; }
          struct DeadStruct { bytes8 secret; }

          function deadHelper(DeadStruct d) returns (bytes8) {
            return d.secret;
          }

          function liveHelper(UsedStruct u) returns (byte) {
            return u.id;
          }
        `,
      };

      const source = `
        import "./lib.cash";
        contract C() {
          function spend(UsedStruct u) {
            require(liveHelper(u) == 0x01);
          }
        }
      `;

      const stock = compileString(source, { files });

      expect(stock.structs?.map((s) => s.name)).toEqual(['UsedStruct']);
    });

    it('retains imported structs referenced only inside a contract body via destructuring, StructName.check, or StructName.unsafe', () => {
      const files = {
        './types.cash': `
          struct BodyDestructured { byte a; bytes3 b; }
          struct BodyChecked { byte a; bytes3 b; }
          struct BodyUnsafe { byte a; bytes3 b; }
          struct DeadOnly { bytes4 x; }
        `,
      };

      const artifact = compileString(
        `
          import "./types.cash";
          contract C() {
            function spend(bytes raw, bytes4 fixed) {
              BodyDestructured { a } = fixed;
              BodyChecked c = BodyChecked.check(raw);
              BodyUnsafe u = BodyUnsafe.unsafe(raw);
              require(a == c.a && c.a == u.a);
            }
          }
        `,
        { files },
      );

      expect(artifact.structs?.map((s) => s.name)).toEqual(['BodyDestructured', 'BodyChecked', 'BodyUnsafe']);
    });
  });

  describe('StructName.unsafe(expr), uint8..uint64 and length check elision', () => {
    const vm = createVirtualMachineBch2026(true);

    // Returns 'accepted', or why the spend fails: the message of the failing require, or else the failing opcode
    function spend({ bytecode, debug }: Artifact, args: Uint8Array[]): string {
      const redeemScript = scriptToBytecode(asmToScript(bytecode));
      const lockingBytecode = scriptToBytecode([Op.OP_HASH256, sha256.hash(sha256.hash(redeemScript)), Op.OP_EQUAL]);
      const unlockingBytecode = scriptToBytecode([...[...args].reverse(), redeemScript]);
      const sourceOutputs: LibauthOutput[] = [{ lockingBytecode, valueSatoshis: 100_000n }];
      const transaction: Transaction = {
        version: 2,
        locktime: 0,
        inputs: [
          {
            outpointIndex: 0,
            outpointTransactionHash: new Uint8Array(32).fill(0x11),
            sequenceNumber: 0xffffffff,
            unlockingBytecode,
          },
        ],
        outputs: [{ lockingBytecode: Uint8Array.of(0x6a), valueSatoshis: 0n }],
      };
      if (vm.verify({ sourceOutputs, transaction }) === true) return 'accepted';

      const failedState = vm.debug({ inputIndex: 0, sourceOutputs, transaction }).at(-1)!;
      const ip = failedState.ip - 1;
      const failedRequire = debug!.requires.find((require) => require.ip === ip);
      return failedRequire?.message ?? Op[failedState.instructions[ip].opcode];
    }

    it('supports StructName.unsafe(expr), chained Extended.unsafe(expr).base, and keeps `unsafe` usable as an identifier', () => {
      const source = `
        struct BaseState {
          uint32 timestamp;
          bytes4 tag;
        }
        struct ExtendedState {
          BaseState base;
          byte flags;
        }
        struct HasUnsafeField {
          byte unsafe;
          bytes3 rest;
        }
        contract UnsafeSyntaxTest() {
          function spend(bytes rawBase, bytes rawExt, int unsafe) {
            BaseState b = BaseState.unsafe(rawBase);
            ExtendedState e = ExtendedState.unsafe(rawExt);
            BaseState b2 = ExtendedState.unsafe(rawExt).base;
            HasUnsafeField f = HasUnsafeField.unsafe(rawBase);
            require(b.tag == b2.tag);
            require(e.flags == 0x01);
            require(f.unsafe == 0x00 || unsafe > 0);
          }
        }
      `;
      const stock = compileString(source);
      // Zero runtime length checks (no OP_SIZE) emitted for .unsafe(...)
      expect(countOp(stock.bytecode, 'OP_SIZE')).toBe(0);

      // 8-byte BaseState + 9-byte ExtendedState: timestamp=0 (00000000), tag=aabbccdd, flags=01
      const validBase = hexToBin('00000000aabbccdd');
      const validExt = hexToBin('00000000aabbccdd01');
      expect(spend(stock, [validBase, validExt, bigIntToVmNumber(1n)])).toBe('accepted');
      expect(spend(stock, [validBase, hexToBin('00000000aabbccdd02'), bigIntToVmNumber(1n)])).toBe('OP_EQUALVERIFY');

      // Arity error on StructName.unsafe()
      expect(() =>
        compileString(`
          struct S { byte a; }
          contract Bad() {
            function f(bytes x) {
              S s = S.unsafe(x, x);
              require(s.a == 0x00);
            }
          }
        `),
      ).toThrow(InvalidStructOperationError);
    });

    it('reads, writes, destructures, and bounds-checks uint8..uint64 fields live on BCH-2026 VM (Y2038 uint32 + full uint64)', () => {
      const uint32Src = `
        struct TimestampRecord {
          uint8 version;
          uint32 timestamp;
          bytes2 tag;
        }
        contract Uint32Test() {
          function checkRoundTrip(bytes7 raw, int expectedTs, int newTs, bytes7 expectedUpdated) {
            TimestampRecord r = TimestampRecord(raw);
            TimestampRecord { version, timestamp } = r;
            require(version == r.version);
            require(timestamp == expectedTs);
            TimestampRecord next = r.with({ timestamp: newTs });
            require(next == expectedUpdated);
            TimestampRecord built = TimestampRecord({ version: version, timestamp: newTs, tag: r.tag });
            require(built == expectedUpdated);
          }
        }
      `;
      const stock32 = compileString(uint32Src);
      expect(stock32.structs![0].fields).toEqual([
        { name: 'version', type: 'uint8', size: 1, offset: 0 },
        { name: 'timestamp', type: 'uint32', size: 4, offset: 1 },
        { name: 'tag', type: 'bytes2', size: 2, offset: 5 },
      ]);

      // Y2038 boundary: 0x80000000 = 2147483648n (LE: 00000080) -> updated to 0xffffffff = 4294967295n (LE: ffffffff)
      // Also test version = 0xff = 255n (high bit set in uint8!)
      const rawY2038 = hexToBin('ff00000080cafe');
      const expectedMax = hexToBin('ffffffffffcafe');
      expect(spend(stock32, [rawY2038, bigIntToVmNumber(0x80000000n), bigIntToVmNumber(0xffffffffn), expectedMax])).toBe(
        'accepted',
      );

      // Zero value round-trip (0 -> 0)
      const rawZero = hexToBin('0000000000cafe');
      expect(spend(stock32, [rawZero, bigIntToVmNumber(0n), bigIntToVmNumber(0n), rawZero])).toBe('accepted');

      // Out-of-range writes MUST trap: negative (-1) and overflow (0x100000000 = 2^32)
      expect(spend(stock32, [rawY2038, bigIntToVmNumber(0x80000000n), bigIntToVmNumber(-1n), expectedMax])).toBe(
        "Field 'timestamp' out of range for uint32",
      );
      expect(spend(stock32, [rawY2038, bigIntToVmNumber(0x80000000n), bigIntToVmNumber(0x100000000n), expectedMax])).toBe(
        "Field 'timestamp' out of range for uint32",
      );

      // Full uint64 range [0, 2^64 - 1]
      const uint64Src = `
        struct Counter64 {
          uint64 value;
        }
        contract Uint64Test() {
          function check(bytes8 raw, int expected, int nextVal, bytes8 expectedNext) {
            Counter64 c = Counter64(raw);
            require(c.value == expected);
            Counter64 updated = Counter64({ value: nextVal });
            require(updated == expectedNext);
          }
        }
      `;
      const stock64 = compileString(uint64Src);
      expect(stock64.structs![0].fields).toEqual([{ name: 'value', type: 'uint64', size: 8, offset: 0 }]);

      const u64Max = (1n << 64n) - 1n; // 18446744073709551615n
      const u64MaxBytes = hexToBin('ffffffffffffffff');
      const u64HighBit = 1n << 63n;
      const u64HighBitBytes = hexToBin('0000000000000080');
      expect(spend(stock64, [u64HighBitBytes, bigIntToVmNumber(u64HighBit), bigIntToVmNumber(u64Max), u64MaxBytes])).toBe(
        'accepted',
      );
      // Reject -1 and 2^64
      expect(spend(stock64, [u64HighBitBytes, bigIntToVmNumber(u64HighBit), bigIntToVmNumber(-1n), u64MaxBytes])).toBe(
        "Field 'value' out of range for uint64",
      );
      expect(spend(stock64, [u64HighBitBytes, bigIntToVmNumber(u64HighBit), bigIntToVmNumber(1n << 64n), u64MaxBytes])).toBe(
        "Field 'value' out of range for uint64",
      );

      // Reserved struct name `uint32` rejected, and uintN write inside loop header rejected
      expect(() =>
        compileString(`
          struct uint32 { bytes4 x; }
          contract Bad() { function f() { require(true); } }
        `),
      ).toThrow(InvalidStructDefinitionError);

      expect(() =>
        compileString(`
          struct S { uint32 ts; }
          contract BadLoop() {
            function f(int n) {
              int i = 0;
              while (i < n && S({ ts: i }).length == 4) {
                i++;
              }
              require(i >= 0);
            }
          }
        `),
      ).toThrow(InvalidStructOperationError);
    });

    it('allows zero-cost bare dynamic-tail destructuring reaching fixedSize while rejecting bare partial destructuring', () => {
      const reachingTailSrc = `
        struct Packet {
          byte kind;
          bytes4 seq;
          bytes payload;
        }
        contract ReachTail() {
          function spend(bytes raw) {
            Packet { kind, payload } = raw;
            require(kind == 0x01);
            require(payload == 0xaa || payload == 0x);
          }
        }
      `;
      const reachLastFixedSrc = `
        struct Packet {
          byte kind;
          bytes4 seq;
          bytes payload;
        }
        contract ReachLastFixed() {
          function spend(bytes raw) {
            Packet { kind, seq } = raw;
            require(kind == 0x01);
            require(seq == 0x11223344);
          }
        }
      `;
      const barePartialEarlySrc = `
        struct Packet {
          byte kind;
          bytes4 seq;
          bytes payload;
        }
        contract PartialEarly() {
          function spend(bytes raw) {
            Packet { kind } = raw;
            require(kind == 0x01);
          }
        }
      `;
      const checkedPartialEarlySrc = `
        struct Packet {
          byte kind;
          bytes4 seq;
          bytes payload;
        }
        contract PartialEarlyChecked() {
          function spend(bytes raw) {
            Packet { kind } = Packet.check(raw);
            require(kind == 0x01);
          }
        }
      `;

      // Bare partial destructuring stopping at offset 1 (< fixedSize 5) MUST be rejected at compile time!
      expect(() => compileString(barePartialEarlySrc)).toThrow(InvalidStructOperationError);
      expect(() => compileString(barePartialEarlySrc)).toThrow(/Packet\.check\(\.\.\.\).*Packet\.unsafe\(\.\.\.\)/);

      const reachTail = compileString(reachingTailSrc);
      expect(countOp(reachTail.bytecode, 'OP_SIZE')).toBe(0);
      // Accepts 5 bytes (empty payload) and 6 bytes, rejects 4-byte input via OP_SPLIT!
      expect(spend(reachTail, [hexToBin('0111223344')])).toBe('accepted');
      expect(spend(reachTail, [hexToBin('0111223344aa')])).toBe('accepted');
      expect(spend(reachTail, [hexToBin('01112233')])).toBe('OP_SPLIT');

      const reachFixed = compileString(reachLastFixedSrc);
      expect(countOp(reachFixed.bytecode, 'OP_SIZE')).toBe(0);
      expect(spend(reachFixed, [hexToBin('0111223344')])).toBe('accepted');
      expect(spend(reachFixed, [hexToBin('0111223344ff')])).toBe('accepted');
      expect(spend(reachFixed, [hexToBin('01112233')])).toBe('OP_SPLIT');

      // Explicit Packet.check(raw) on partial destructuring emits OP_SIZE guard!
      const partial = compileString(checkedPartialEarlySrc);
      expect(countOp(partial.bytecode, 'OP_SIZE')).toBe(1);
      expect(spend(partial, [hexToBin('0111223344')])).toBe('accepted');
      expect(spend(partial, [hexToBin('01112233')])).toBe("Struct 'Packet' requires at least 5 bytes");
    });

    it('emits IP-anchored artifact.debug.proofObligations for unsafe casts (also in frames)', () => {
      const source = [
        'pragma cashscript ^0.14.0;',
        'struct FixedRec {',
        '  byte kind;',
        '  bytes4 val;',
        '}',
        'struct DynRec {',
        '  bytes3 hdr;',
        '  bytes body;',
        '}',
        'contract ProofObligationTest(bytes4 ctorVal) {',
        '  function spend(bytes rawFixed, bytes rawDyn, bytes5 alreadyExact) {',
        '    FixedRec f = FixedRec.unsafe(rawFixed);',
        '    DynRec d = DynRec.unsafe(rawDyn);',
        '    FixedRec exact = FixedRec.unsafe(alreadyExact);',
        '    require(f.val == ctorVal);',
        '    require(d.hdr == 0x010203);',
        '    require(exact.val == ctorVal);',
        '  }',
        '}',
      ].join('\n');

      const art = compileString(source);
      const obs = art.debug?.proofObligations;
      expect(obs).toBeDefined();
      // `FixedRec.unsafe(alreadyExact)` is statically proven bytes5 === 5 -> emits NO proof obligation!
      expect(obs).toHaveLength(2);
      const fixedOb = obs!.find((o) => o.type === 'FixedRec')!;
      const dynOb = obs!.find((o) => o.type === 'DynRec')!;
      expect(fixedOb).toMatchObject({
        type: 'FixedRec',
        kind: 'exactLength',
        bytes: 5,
        line: 12,
      });
      expect(fixedOb.stackIndex).toBeGreaterThanOrEqual(0);
      expect(fixedOb.ip).toBeGreaterThanOrEqual(art.constructorInputs.length);
      expect(fixedOb.ip).toBeLessThanOrEqual(asmToScript(art.bytecode).length + art.constructorInputs.length);

      expect(dynOb).toMatchObject({
        type: 'DynRec',
        kind: 'minLength',
        bytes: 3,
        line: 13,
      });
      expect(dynOb.stackIndex).toBeGreaterThanOrEqual(0);
      expect(dynOb.ip).toBeGreaterThanOrEqual(art.constructorInputs.length);
      expect(dynOb.ip).toBeLessThanOrEqual(asmToScript(art.bytecode).length + art.constructorInputs.length);

      // Top-level artifact NEVER carries proofObligations
      expect('proofObligations' in art).toBe(false);

      // Defined OP_DEFINE helper in an imported file attaches frame-local proofObligations with sourceFile
      const files = {
        './helpers.cash': [
          'struct Pair { bytes4 a; bytes4 b; }',
          'function checkPair(bytes raw, bytes4 expected) {',
          '  Pair p = Pair.unsafe(raw);',
          '  require(p.a == expected);',
          '  require(p.b == expected);',
          '}',
        ].join('\n'),
      };
      const importedSrc = [
        'import "./helpers.cash";',
        'contract HelperProof() {',
        '  function spend(bytes r1, bytes r2, bytes4 e) {',
        '    checkPair(r1, e);',
        '    checkPair(r2, e);',
        '    require(r1.length > 0);',
        '  }',
        '}',
      ].join('\n');

      const importedArt = compileString(importedSrc, { files });
      const frame = importedArt.debug?.functions?.find((f) => f.name === 'checkPair');
      expect(frame).toBeDefined();
      expect(frame!.proofObligations).toBeDefined();
      expect(frame!.proofObligations).toHaveLength(1);
      expect(frame!.proofObligations![0]).toMatchObject({
        stackIndex: 0,
        type: 'Pair',
        kind: 'exactLength',
        bytes: 8,
        sourceFile: 'helpers.cash',
        line: 3,
      });
    });

    it('updates proofObligation stackIndex across OP_SWAP peephole elision and never merges distinct unsafe casts', () => {
      // `require(expected == S.unsafe(raw))` with param stack [raw, expected]:
      // OP_SWAP OP_EQUAL -> OP_EQUAL leaves `expected` at stack[0] and `raw` at stack[1],
      // so the proof obligation MUST anchor at OP_EQUAL with stackIndex === 1 (pointing at `raw`, not `expected`).
      const swapSrc = [
        'struct S { bytes4 x; }',
        'contract SwapProof() {',
        '  function spend(bytes raw, bytes4 expected) {',
        '    require(expected == S.unsafe(raw));',
        '  }',
        '}',
      ].join('\n');

      const art = compileString(swapSrc);
      const obs = art.debug?.proofObligations;
      expect(obs).toBeDefined();
      expect(obs).toHaveLength(1);
      const ob = obs![0];
      const ops = asmToScript(art.bytecode);
      expect(ops[ob.ip]).toBe(Op.OP_EQUAL);
      expect(ob).toMatchObject({
        stackIndex: 1,
        type: 'S',
        kind: 'exactLength',
        bytes: 4,
        line: 4,
      });

      // Two distinct same-size unsafe casts on the same raw input MUST both emit their own ProofObligations
      // (CSE must never collapse A.unsafe(raw) and B.unsafe(raw) into one obligation).
      const multiCastSrc = [
        'struct A { bytes4 x; }',
        'struct B { bytes4 y; }',
        'contract DualUnsafe() {',
        '  function spend(bytes raw, bytes4 exp1, bytes4 exp2) {',
        '    require(A.unsafe(raw).x == exp1);',
        '    require(B.unsafe(raw).y == exp2);',
        '  }',
        '}',
      ].join('\n');

      const multiCastArt = compileString(multiCastSrc);
      const multiCastObs = multiCastArt.debug?.proofObligations;
      expect(multiCastObs).toBeDefined();
      expect(multiCastObs).toHaveLength(2);
      expect(multiCastObs!.map((o) => o.type).sort()).toEqual(['A', 'B']);
      for (const multiCastOb of multiCastObs!) {
        expect(multiCastOb.stackIndex).toBeGreaterThanOrEqual(0);
        expect(multiCastOb.kind).toBe('exactLength');
        expect(multiCastOb.bytes).toBe(4);
      }
    });

    it('writes number literals in the fewest bytes, with the same result as the runtime conversion', () => {
      const widths = [1, 2, 3, 4, 5, 6, 7, 8];
      const compileField = (type: string, value: string): Artifact =>
        compileString(`
          struct S { ${type} a; }
          contract Test() { function spend(int n, bytes expected) { require(S({ a: ${value} }) == expected); require(n == n); } }
        `);
      const cases = widths.flatMap((width) => {
        const limit = 1n << BigInt(8 * width);
        const unsignedValues = [0n, 1n, 16n, 17n, limit / 2n - 1n, limit / 2n, limit - 1n];
        const signedValues = [0n, 1n, -1n, 17n, limit / 2n - 1n, 1n - limit / 2n];
        return [
          { type: `uint${8 * width}`, values: unsignedValues, invalid: [-1n, limit] },
          { type: `int${8 * width}`, values: signedValues, invalid: [limit / 2n, -limit / 2n] },
        ];
      });

      cases.forEach(({ type, values, invalid }) => {
        const width = Number(type.replace(/\D/g, '')) / 8;
        const runtime = compileField(type, 'n');
        values.forEach((value) => {
          const literal = compileField(type, String(value));
          const magnitude = value < 0n ? -value : value;
          const expected = Uint8Array.from({ length: width }, (_, i) => Number((magnitude >> BigInt(8 * i)) & 0xffn));
          if (value < 0n) expected[width - 1] |= 0x80;

          const args = [bigIntToVmNumber(value), expected];
          expect(spend(literal, args), `${type} ${value}`).toBe('accepted');
          expect(spend(runtime, args), `${type} ${value}`).toBe('accepted');
          expect(countOp(literal.bytecode, 'OP_SPLIT')).toBe(0);
          const asBytes = scriptToBytecode([expected]).length;
          const asNumber = scriptToBytecode([
            bigIntToVmNumber(value),
            bigIntToVmNumber(BigInt(width)),
            Op.OP_NUM2BIN,
          ]).length;
          const comparison = bytecodeSize(compileField('int8', '1').bytecode) - 1;
          expect(bytecodeSize(literal.bytecode) - comparison, `${type} ${value}`).toBe(Math.min(asBytes, asNumber));
        });
        invalid.forEach((value) => expect(() => compileField(type, String(value))).toThrow(/does not fit in field 'a'/));
      });

      expect(compileField('uint8', '1').bytecode).toMatch(/^OP_1 /);
      expect(compileField('uint32', '1').bytecode).toMatch(/^OP_1 OP_4 OP_NUM2BIN /);
      expect(compileField('uint32', '4294967295').bytecode).toMatch(/^ffffffff /);
    });

    it('allows number literals for uintN fields in a loop header', () => {
      const source = `
        struct S { uint32 a; }
        contract Test() {
          function spend(int n) {
            int i = 0;
            while (i < n && S({ a: 1 }).length == 4) { i++; }
            require(i == n);
          }
        }
      `;
      expect(spend(compileString(source), [bigIntToVmNumber(3n)])).toBe('accepted');
    });

    it('does not read unused fields, unless that is what checks the length', () => {
      const compileTargets = (targets: string, source = 'S.check(raw)', options = {}, parameter = 'bytes raw'): Artifact =>
        compileString(
          `
          struct S { uint8 a; uint32 b; bytes2 c; uint8 d; }
          struct D { uint8 a; bytes4 b; bytes tail; }
          contract Test() { function spend(${parameter}) { ${targets} = ${source}; require(a == 1); } }
          `,
          options,
        );
      const bytecodeOf = (...args: Parameters<typeof compileTargets>): string => compileTargets(...args).bytecode;

      expect(bytecodeOf('S { a, unused b, unused c, unused d }')).toBe(bytecodeOf('S { a }'));
      expect(bytecodeOf('S { unused d, a }', 'S.unsafe(raw)')).toBe(bytecodeOf('S { a }', 'S.unsafe(raw)'));
      expect(bytecodeOf('D { a, unused b, unused tail }', 'D.check(raw)')).toBe(bytecodeOf('D { a }', 'D.check(raw)'));

      // `D { a }` is not allowed on plain bytes, because reading `b` is what makes sure that there are at least 5 bytes
      const bare = compileTargets('D { a, unused b }', 'raw');
      expect(spend(bare, [hexToBin('0111223344')])).toBe('accepted');
      expect(spend(bare, [hexToBin('01112233')])).toBe('OP_SPLIT');

      // Without parameter checks the length is not checked by reading unused fields either, same as leaving them out
      const unchecked = { enforceFunctionParameterTypes: false };
      const uncheckedParameter = compileTargets('D { a, unused b }', 'raw', unchecked, 'D raw');
      expect(uncheckedParameter.bytecode).toBe(bytecodeOf('D { a }', 'raw', unchecked, 'D raw'));
      expect(spend(uncheckedParameter, [hexToBin('01')])).toBe('accepted');
      expect(spend(compileTargets('D { a, unused b }', 'raw', {}, 'D raw'), [hexToBin('01')])).toBe(
        "Struct 'D' requires at least 5 bytes",
      );
    });

    it('still evaluates the source when all destructured fields are unused', () => {
      const source = `
        struct S { uint8 a; uint8 b; }
        function parse(bytes2 raw) returns (S) { require(raw != 0x0000, "empty state"); return S(raw); }
        contract Test() { function spend(bytes2 raw) { S { unused a, unused b } = parse(raw); require(true); } }
      `;
      expect(spend(compileString(source), [hexToBin('0102')])).toBe('accepted');
      expect(spend(compileString(source), [hexToBin('0000')])).not.toBe('accepted');
    });

    it('enforces explicit StructName.check(expr) on fixed-size and dynamic-tail structs with live VM validation', () => {
      const fixedCheckedSrc = `
        struct LoanState {
          byte id;
          bytes4 amount;
        }
        contract CheckedFixed() {
          function spend(bytes raw) {
            LoanState s = LoanState.check(raw);
            require(s.id == 0x01 && s.amount == 0x11223344);
          }
        }
      `;
      const fixedChainedCheckedSrc = `
        struct LoanState {
          byte id;
          bytes4 amount;
        }
        contract CheckedChained() {
          function spend(bytes raw) {
            require(LoanState.check(raw).amount == 0x11223344);
          }
        }
      `;
      const fixedDestructureCheckedSrc = `
        struct LoanState {
          byte id;
          bytes4 amount;
        }
        contract CheckedDestructure() {
          function spend(bytes raw) {
            LoanState { id, amount } = LoanState.check(raw);
            require(id == 0x01 && amount == 0x11223344);
          }
        }
      `;
      const dynCheckedSrc = `
        struct Receipt {
          byte tag;
          bytes4 amount;
          bytes memo;
        }
        contract CheckedDyn() {
          function spend(bytes raw) {
            Receipt r = Receipt.check(raw);
            require(r.tag == 0xaa);
          }
        }
      `;

      const fixedArt = compileString(fixedCheckedSrc);
      expect(fixedArt.bytecode).toContain('OP_SIZE OP_5 OP_NUMEQUALVERIFY');
      expect(spend(fixedArt, [hexToBin('0111223344')])).toBe('accepted');
      expect(spend(fixedArt, [hexToBin('01112233')])).toBe("Struct 'LoanState' requires exactly 5 bytes");
      expect(spend(fixedArt, [hexToBin('011122334400')])).toBe("Struct 'LoanState' requires exactly 5 bytes");

      const chainedArt = compileString(fixedChainedCheckedSrc);
      expect(chainedArt.bytecode).toContain('OP_SIZE OP_5 OP_NUMEQUALVERIFY');
      expect(spend(chainedArt, [hexToBin('0111223344')])).toBe('accepted');
      expect(spend(chainedArt, [hexToBin('01112233')])).toBe("Struct 'LoanState' requires exactly 5 bytes");
      expect(spend(chainedArt, [hexToBin('011122334400')])).toBe("Struct 'LoanState' requires exactly 5 bytes");

      const destrArt = compileString(fixedDestructureCheckedSrc);
      expect(countOp(destrArt.bytecode, 'OP_SIZE')).toBe(1);
      expect(spend(destrArt, [hexToBin('0111223344')])).toBe('accepted');
      expect(spend(destrArt, [hexToBin('01112233')])).toBe("Struct 'LoanState' requires exactly 5 bytes");
      expect(spend(destrArt, [hexToBin('011122334400')])).toBe("Struct 'LoanState' requires exactly 5 bytes");

      const dynArt = compileString(dynCheckedSrc);
      expect(dynArt.bytecode).toContain('OP_SIZE OP_5 OP_GREATERTHANOREQUAL OP_VERIFY');
      expect(spend(dynArt, [hexToBin('aa11223344')])).toBe('accepted');
      expect(spend(dynArt, [hexToBin('aa11223344ff')])).toBe('accepted');
      expect(spend(dynArt, [hexToBin('aa112233')])).toBe("Struct 'Receipt' requires at least 5 bytes");
    });

    it('makes StructName.check(bytesN) and bare StructName(bytesN) zero-op pass-throughs, keeps `check` as a contextual identifier, and rejects invalid casts', () => {
      const zeroOpSrc = `
        struct Fixed5 {
          byte check;
          bytes4 data;
        }
        struct Dyn5 {
          byte tag;
          bytes4 data;
          bytes tail;
        }
        struct OnlyTail {
          bytes payload;
        }
        contract ZeroOpCasts() {
          function check(bytes5 exact, bytes8 longer, bytes raw, int check) {
            Fixed5 f1 = Fixed5(exact);
            Fixed5 f2 = Fixed5.check(exact);
            Fixed5 f3 = Fixed5.check(f1);
            Dyn5 d1 = Dyn5(exact);
            Dyn5 d2 = Dyn5(longer);
            Dyn5 d3 = Dyn5.check(longer);
            Dyn5 d4 = Dyn5.check(d1);
            OnlyTail t = OnlyTail(raw);
            require(f1.check == f2.check && f2.check == f3.check);
            require(d1.tag == d2.tag && d3.tag == d4.tag);
            require(t.payload == raw && check >= 0);
          }
        }
      `;
      const art = compileString(zeroOpSrc, { enforceFunctionParameterTypes: false });
      expect(countOp(art.bytecode, 'OP_SIZE')).toBe(0);

      // Flow-sensitive narrowing (`require(raw.length == 5)`) allows zero-op bare StructName(raw)
      const narrowedSrc = `
        struct Fixed5 { byte a; bytes4 b; }
        contract Narrowed() {
          function spend(bytes raw) {
            require(raw.length == 5);
            Fixed5 f = Fixed5(raw);
            Fixed5 { a, b } = raw;
            require(f.a == a && f.b == b);
          }
        }
      `;
      const narrowedArt = compileString(narrowedSrc);
      // Only the user's explicit `require(raw.length == 5)` emits OP_SIZE (1 total, not 3!)
      expect(countOp(narrowedArt.bytecode, 'OP_SIZE')).toBe(1);

      // Bare StructName(unboundedBytes) rejected for fixed-size & dynamic-tail structs
      expect(() =>
        compileString(`
          struct Fixed5 { byte a; bytes4 b; }
          contract Bad() { function spend(bytes raw) { Fixed5 f = Fixed5(raw); require(f.a == 0x01); } }
        `),
      ).toThrow(InvalidStructOperationError);
      expect(() =>
        compileString(`
          struct Fixed5 { byte a; bytes4 b; }
          contract Bad() { function spend(bytes raw) { Fixed5 f = Fixed5(raw); require(f.a == 0x01); } }
        `),
      ).toThrow(/Fixed5\.check\(\.\.\.\).*Fixed5\.unsafe\(\.\.\.\)/);

      expect(() =>
        compileString(`
          struct Dyn5 { byte a; bytes4 b; bytes tail; }
          contract Bad() { function spend(bytes raw) { Dyn5 d = Dyn5(raw); require(d.a == 0x01); } }
        `),
      ).toThrow(InvalidStructOperationError);

      // Bare fixed-size destructuring on unbounded bytes rejected
      expect(() =>
        compileString(`
          struct Fixed5 { byte a; bytes4 b; }
          contract Bad() { function spend(bytes raw) { Fixed5 { a, b } = raw; require(a == 0x01 && b == 0x00000000); } }
        `),
      ).toThrow(InvalidStructOperationError);

      // StructName.check(...) rejects mismatched bounded sizes, non-bytes, and wrong arity
      expect(() =>
        compileString(`
          struct Fixed5 { byte a; bytes4 b; }
          contract Bad() { function spend(bytes4 x) { Fixed5 f = Fixed5.check(x); require(f.a == 0x01); } }
        `),
      ).toThrow(CastTypeError);
      expect(() =>
        compileString(`
          struct Dyn5 { byte a; bytes4 b; bytes tail; }
          contract Bad() { function spend(bytes4 x) { Dyn5 d = Dyn5.check(x); require(d.a == 0x01); } }
        `),
      ).toThrow(CastTypeError);
      expect(() =>
        compileString(`
          struct Fixed5 { byte a; bytes4 b; }
          contract Bad() { function spend(int n) { Fixed5 f = Fixed5.check(n); require(f.a == 0x01); } }
        `),
      ).toThrow(CastTypeError);
      expect(() =>
        compileString(`
          struct Fixed5 { byte a; bytes4 b; }
          contract Bad() { function spend(bytes a, bytes b) { Fixed5 f = Fixed5.check(a, b); require(f.a == 0x01); } }
        `),
      ).toThrow(InvalidStructOperationError);
      expect(() =>
        compileString(`
          contract Bad() { function spend(bytes raw) { bytes x = MissingStruct.check(raw); require(x == raw); } }
        `),
      ).toThrow(UndefinedReferenceError);
    });
  });
});

describe('using structs together with other types', () => {
  const bytecodeOf = (definition: string, parameters: string, body: string): string =>
    compileString(`${definition} contract Test() { function spend(${parameters}) { ${body} } }`).bytecode;

  it.each([
    ['more than one field', 'struct State { bytes4 a; bytes4 b; }'],
    ['a single field', 'struct State { bytes8 a; }'],
  ])('does not change a cast value when an unsafe cast to a struct with %s is added', (_, definition) => {
    const withStruct = bytecodeOf(definition, 'int n, bytes x', 'require(State.unsafe(bytes(n)) == x);');
    expect(withStruct).toBe(bytecodeOf('', 'int n, bytes x', 'require(bytes(n) == x);'));
  });

  it('does not change a cast value when the only field is read or destructured', () => {
    const definition = 'struct State { bytes8 a; }';
    const expected = bytecodeOf('', 'int n, bytes x', 'require(bytes(n) == x);');
    expect(bytecodeOf(definition, 'int n, bytes x', 'require(State.unsafe(bytes(n)).a == x);')).toBe(expected);
    expect(
      bytecodeOf(definition, 'int n, bytes x', 'State { a } = State.unsafe(bytes(n)); require(a == x);').replace(
        ' OP_NIP',
        '',
      ),
    ).not.toContain('OP_NUM2BIN');
  });

  it('reads fields with a name that starts like a built-in member', () => {
    const names = [
      'withdrawn',
      'valueX',
      'lengthX',
      'splitRatio',
      'sliced',
      'tokenAmountLeft',
      'value',
      'unsafe',
      'check',
      'reversed',
    ];
    names.forEach((name) => {
      const definition = `struct State { bytes4 ${name}; byte other; }`;
      expect(bytecodeOf(definition, 'State s, bytes4 x', `require(s.${name} == x);`)).toBe(
        bytecodeOf('', 'bytes5 s, bytes4 x', 'require(s.split(4)[0] == x);'),
      );
    });
  });

  it('compares a struct with a dynamic tail to a literal', () => {
    const definition = 'struct State { byte a; bytes tail; }';
    expect(bytecodeOf(definition, 'bytes x', 'require(State.unsafe(x) == 0x0102);')).toBe('0102 OP_EQUAL');
    expect(() => bytecodeOf('struct A { bytes4 a; } ', 'A a', 'require(a == 0x0102);')).toThrow(/bytes2/);
    expect(() =>
      bytecodeOf('struct A { byte a; bytes b; } struct B { byte a; bytes b; }', 'A a, B b', 'require(a == b);'),
    ).toThrow();
  });

  it('allows casting empty bytes to any length', () => {
    expect(bytecodeOf('', 'bytes x', 'bytes32 category = unsafe_bytes32(0x); require(x == category);')).toBe(
      'OP_0 OP_EQUAL',
    );
  });
});
