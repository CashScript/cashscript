import { ObservationId, summarizeString } from '../src/index.js';
import { summaryOf } from './helpers.js';

const ids = (name: string, functionName?: string): ObservationId[] =>
  summaryOf(name, functionName).observations.map((o) => o.id);

describe('observations', () => {
  describe('output-shared-by-inputs', () => {
    it('is raised when output 0 is derived from the active input and the input count is free', () => {
      const [observation] = summaryOf('observations/escrow-shared.cash').observations;
      expect(observation).toMatchObject({
        id: 'output-shared-by-inputs',
        positions: ['out[0]'],
        details: { fields: ['value'] },
      });
    });

    it('is not raised when the input count is pinned to 1', () => {
      expect(ids('observations/escrow-single-input.cash')).not.toContain('output-shared-by-inputs');
    });

    it('is not raised when the output index follows the active input', () => {
      expect(ids('shapes/helpers.cash')).not.toContain('output-shared-by-inputs');
    });
  });

  describe('recreated-output-fields-unconstrained', () => {
    it('lists the fields a recreated output leaves unconstrained', () => {
      const [observation] = summaryOf('observations/oracle-partial.cash').observations;
      expect(observation).toMatchObject({
        id: 'recreated-output-fields-unconstrained',
        positions: ['out[0]'],
        details: { unconstrained: ['value', 'tokenAmount'] },
      });
    });

    it('counts a field set from a function argument as only partly constrained', () => {
      const [observation] = summaryOf('observations/oracle-complete.cash').observations;
      expect(observation.details).toEqual({ unconstrained: [], partlyConstrained: ['nftCommitment'] });
    });

    it('is not raised when all five fields are fixed', () => {
      const code = `contract C(bytes8 state) { function f() {
        require(this.activeInputIndex == 0);
        require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
        require(tx.outputs[0].tokenCategory == tx.inputs[0].tokenCategory);
        require(tx.outputs[0].nftCommitment == state);
        require(tx.outputs[0].value == tx.inputs[0].value);
        require(tx.outputs[0].tokenAmount == 0);
      } }`;
      expect(summarizeString(code).functions[0].observations).toEqual([]);
    });

    it('counts a field fixed on both branches of an if/else as constrained', () => {
      const code = `contract C() { function f(bytes8 a, bool reset) {
        require(this.activeInputIndex == 0);
        require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
        require(tx.outputs[0].tokenCategory == tx.inputs[0].tokenCategory);
        require(tx.outputs[0].value == tx.inputs[0].value);
        if (reset) { require(tx.outputs[0].nftCommitment == 0x); } else { require(tx.outputs[0].nftCommitment == a); }
      } }`;
      const [observation] = summarizeString(code).functions[0].observations;
      expect(observation.details?.unconstrained).toEqual(['tokenAmount']);
    });
  });

  describe('category-exclusion-only', () => {
    it('says when a full tokenCategory is compared with a 32-byte category', () => {
      const [observation] = summaryOf('observations/guard-full-category.cash').observations;
      expect(observation.id).toEqual('category-exclusion-only');
      expect(observation.positions).toEqual(['out[1]']);
      expect(observation.details?.comparison).toMatch(
        /full tokenCategory .* declared as bytes32 \(a width the VM does not check\), so mutable and minting/,
      );
    });

    it('says when the comparison goes through the 32-byte category id', () => {
      const [observation] = summaryOf('observations/guard-split-category.cash').observations;
      expect(observation.id).toEqual('category-exclusion-only');
      expect(observation.details?.comparison).toMatch(/category id is compared, so every capability is excluded/);
    });

    it('is not raised when the category is also constrained by equality', () => {
      expect(ids('shapes/locals.cash')).not.toContain('category-exclusion-only');
    });
  });

  describe('category-only-input', () => {
    it('is raised for a role token checked by its bare category only', () => {
      const [observation] = summaryOf('observations/role-bare.cash').observations;
      expect(observation).toMatchObject({
        id: 'category-only-input',
        positions: ['in[1]'],
        details: { category: 'adminCategory', comparison: 'fullCategory' },
      });
    });

    it('is not raised when the commitment is checked as well', () => {
      expect(ids('observations/role-commitment.cash')).toEqual([]);
    });
  });
});
