import { summarizeString } from '../src/index.js';
import { constrained, input, output, statusOf, summaryOf } from './helpers.js';

describe('summary: language shapes', () => {
  it('reads literal and active-relative indices', () => {
    const f = summaryOf('shapes/indices.cash');
    expect(constrained(output(f, '0'), 'value')[0]).toMatchObject({ operator: '==', value: '1000', strength: 'constant' });
    const relative = output(f, 'this.activeInputIndex+1');
    expect(relative.index).toEqual({ kind: 'activeRelative', offset: 1 });
    expect(constrained(relative, 'lockingBytecode')[0]).toMatchObject({
      strength: 'copiedFromInput',
      copiedFrom: 'this.activeInputIndex',
    });
    expect(constrained(input(f, 'this.activeInputIndex+1'), 'outpointTransactionHash')[0]).toMatchObject({
      value: 'in[this.activeInputIndex].outpointTransactionHash',
    });
  });

  it('propagates constants and copies through locals, including reassignment', () => {
    const f = summaryOf('shapes/locals.cash');
    expect(constrained(output(f, '2'), 'value')[0]).toMatchObject({ value: 'amount', strength: 'expression' });
    expect(f.definitions.amount).toEqual('in[0].value - 1000');
    expect(constrained(output(f, '2'), 'tokenCategory')[0]).toMatchObject({ value: 'category', strength: 'constant' });
    expect(constrained(output(f, '3'), 'tokenCategory')[0]).toMatchObject({ value: '0x', strength: 'constant' });
  });

  it('follows split, slice, tuples and casts back to the field', () => {
    const f = summaryOf('shapes/split-slice.cash');
    const category = constrained(input(f, '0'), 'tokenCategory');
    expect(category.map((e) => e.projection)).toEqual(['[0:32] (category id)', '[32:] (capability)']);
    const commitment = constrained(input(f, '0'), 'nftCommitment');
    expect(commitment[0]).toMatchObject({ projection: '[0:1]', value: '0x07' });
    expect(constrained(output(f, '0'), 'nftCommitment').map((e) => e.projection)).toEqual(['int([1:5])', '.length']);
  });

  it('splits a constraint on an output index assigned in a branch into one constraint per branch', () => {
    const f = summaryOf('shapes/branch-index.cash');
    const lock0 = constrained(output(f, '0'), 'lockingBytecode');
    expect(lock0.map((e) => [e.value, e.condition])).toEqual([
      ['in[this.activeInputIndex].lockingBytecode', ['!closing']],
      ['LockingBytecodeP2PKH(owner)', ['closing']],
    ]);
    expect(constrained(output(f, '1'), 'lockingBytecode')[0].condition).toEqual(['!closing']);
  });

  it('follows a cursor advanced in branches into a loop over the remaining outputs', () => {
    const f = summaryOf('shapes/cursor.cash');
    expect(constrained(output(f, '1'), 'tokenAmount')[0]).toMatchObject({
      strength: 'functionArgument',
      condition: ['withdrawn > 0'],
    });
    expect(constrained(output(f, '2'), 'tokenCategory')[0].condition).toEqual(['withdrawn > 0']);
    const loop = f.outputs.find((p) => p.index.kind === 'loop')!;
    expect(loop.index).toMatchObject({ kind: 'loop', to: 'tx.outputs.length' });
    expect(f.furtherOutputs).toEqual({ kind: 'loop', fromIndex: 3, line: 11 });
  });

  it('quantifies a counted loop and unrolls a constant one', () => {
    const f = summaryOf('shapes/counted-loop.cash');
    const loop = f.outputs.find((p) => p.index.kind === 'loop')!;
    expect(loop.index).toMatchObject({ from: '2', to: 'tx.outputs.length' });
    expect(constrained(loop, 'tokenCategory')[0]).toMatchObject({ operator: '!=', strength: 'exclusion' });
    expect(constrained(output(f, '0'), 'value')[0]).toMatchObject({ operator: '>=', strength: 'inequality' });
    expect(constrained(output(f, '1'), 'value')[0]).toMatchObject({ operator: '>=', strength: 'inequality' });
    expect(f.loops.map((l) => l.handling)).toEqual(['counted', 'unrolled']);
    expect(f.outputCount.max).toEqual(6);
  });

  it('lists the checks of a data-dependent loop as not analysed, and never as constraints', () => {
    const f = summaryOf('shapes/data-loop.cash');
    expect(f.notAnalysed.map((n) => n.source.line)).toEqual([8, 10]);
    expect(f.accounting).toEqual({ checks: 4, analysed: 2, notAnalysed: 2, unreachable: 0, complete: true });
    expect(statusOf(output(f, '0'), 'lockingBytecode')).toEqual(['constrained', 'notAnalysed']);
    expect(f.furtherOutputs).toMatchObject({ kind: 'notAnalysed', fields: ['lockingBytecode'] });
  });

  it('inlines helper functions, including a bool-returning helper inside require', () => {
    const f = summaryOf('shapes/helpers.cash');
    expect(constrained(output(f, '1'), 'tokenCategory')[0]).toMatchObject({ value: '0x' });
    expect(constrained(output(f, '1'), 'tokenCategory')[0].source.via?.[0]).toMatch(/^requireNoToken\(\)/);
    const recreated = output(f, 'this.activeInputIndex');
    expect(constrained(recreated, 'lockingBytecode')[0].strength).toEqual('copiedFromInput');
    expect(constrained(recreated, 'value')[0].strength).toEqual('copiedFromInput');
  });

  it('resolves imported constants and helpers, keeping the constant names', () => {
    const f = summaryOf('shapes/imports.cash');
    expect(f.activeInputIndex).toEqual({ kind: 'fixed', index: 0 });
    expect(constrained(input(f, '0'), 'tokenCategory')[0].value).toEqual('category + MUTABLE');
    expect(constrained(output(f, '0'), 'value')[0].value).toEqual('DUST');
    expect(constrained(output(f, '0'), 'nftCommitment')[0].source.file).toEqual('lib/shared.cash');
  });

  it('splits &&, keeps || as one-of or as a relation, and reads !A || B as a condition', () => {
    const f = summaryOf('shapes/boolean.cash');
    expect(constrained(output(f, '0'), 'value').map((e) => e.operator)).toEqual(['>', '<']);
    expect(constrained(output(f, '0'), 'lockingBytecode')[0]).toMatchObject({ operator: 'in', strength: 'oneOf' });
    expect(constrained(output(f, '1'), 'tokenCategory')[0]).toMatchObject({ operator: '!=', value: 'category + 0x02' });
    expect(constrained(output(f, '1'), 'nftCommitment')[0]).toMatchObject({
      value: '0x',
      condition: ['out[1].tokenCategory == category'],
    });
    // a disjunction over two outputs pins neither of them
    expect(constrained(output(f, '2'), 'value')[0]).toMatchObject({ condition: ['out[3].value != 1000'] });
  });

  it('renders value and token conservation as relations without solving them', () => {
    const f = summaryOf('shapes/conservation.cash');
    expect(f.relations.map((r) => r.expression)).toEqual([
      'paid <= 10000',
      '(out[0].tokenAmount + out[1].tokenAmount) == in[0].tokenAmount',
    ]);
    expect(constrained(output(f, '0'), 'value')[0]).toMatchObject({ strength: 'relation', operator: 'relation' });
    expect(constrained(output(f, '1'), 'tokenAmount')[0].strength).toEqual('relation');
  });

  it('summarises every function of a multi-function contract', () => {
    const summary = summaryOf('shapes/multi.cash', 'inherit');
    expect(summary.signatures[0]).toMatchObject({
      key: 'pk',
      keyOrigin: 'argumentComparedWithConstant',
      keyComparison: 'hash160(pk) == heir',
    });
    expect(summary.timeChecks.map((t) => t.expression)).toEqual(['this.age >= 1000']);
    const refresh = summaryOf('shapes/multi.cash', 'refresh');
    expect(refresh.inputCount.exact).toEqual(1);
    expect(refresh.observations).toEqual([expect.objectContaining({ id: 'recreated-output-fields-unconstrained' })]);
  });

  it('says plainly when a function constrains no output', () => {
    const f = summaryOf('shapes/no-outputs.cash');
    expect(f.outputs).toEqual([]);
    expect(f.furtherOutputs).toEqual({ kind: 'unconstrained', fromIndex: 0 });
    expect(f.signatures[0]).toMatchObject({ key: 'owner', keyOrigin: 'constant' });
  });

  it('lists the outputs within a constant count bound that nothing constrains', () => {
    const f = summarizeString(
      'contract C() { function f() { require(tx.outputs[2].value == 1); require(tx.outputs.length <= 3); } }',
    ).functions[0];
    expect(f.outputs.map((p) => p.label)).toEqual(['0', '1', '2']);
    expect(statusOf(output(f, '0'), 'value')).toEqual(['unconstrained']);
    expect(f.furtherOutputs).toEqual({ kind: 'none', reason: 'output count bound' });
  });

  it('includes the locktime guard the compiler injects', () => {
    const f = summarizeString('contract C() { function f() { require(tx.locktime > 5); } }').functions[0];
    expect(f.timeChecks.map((t) => t.expression)).toEqual(['tx.time >= tx.locktime', 'tx.locktime > 5']);
    expect(f.timeChecks[0].source.text).toMatch(/injected by the compiler/);
  });
});
