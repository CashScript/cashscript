// Regression tests for the soundness review: one block per finding. Each states what the summary must not claim,
// and what it says instead. The VM-differential test (vm-differential.test.ts) runs the same shapes on the VM.
import { ConstrainedEntry, FunctionSummary, summarizeString, SummaryOptions } from '../src/index.js';
import { constrained, entries, input, output, statusOf } from './helpers.js';

const summarise = (body: string, options: SummaryOptions = {}, params = ''): FunctionSummary =>
  summarizeString(`contract T(${params}) { ${body} }`, options).functions[0];

const L1 = `0x${'00'.repeat(31)}01`;
const L2 = `0x${'00'.repeat(31)}02`;

describe('B1: loops whose counter is not a plain +1 step are not quantified', () => {
  it('treats a for loop that also assigns its counter in the body as data-dependent', () => {
    const f = summarise(`function f(int n) {
      for (int i = 0; i < n; i = i + 1) { require(tx.outputs[i].value == 1000); i = i + 1; }
      require(n > 0);
    }`);
    expect(f.outputs.some((p) => p.index.kind === 'loop')).toBe(false);
    expect(f.notAnalysed).toHaveLength(1);
    expect(f.furtherOutputs).toMatchObject({ kind: 'notAnalysed', fields: ['value'] });
  });

  it('does not quantify a step other than +1', () => {
    const f = summarise(`function f(int n) {
      for (int i = 0; i < n; i = i + 2) { require(tx.outputs[i].value == 1000); }
      require(n > 0);
    }`);
    expect(f.loops[0].handling).toEqual('dataDependent');
    expect(f.notAnalysed).toHaveLength(1);
  });

  it('still unrolls a literal bound, whatever the step', () => {
    const f = summarise(`function f() {
      for (int i = 0; i < 4; i = i + 2) { require(tx.outputs[i].value == 1000); }
    }`);
    expect(f.loops[0]).toMatchObject({ handling: 'unrolled', iterations: 2 });
    expect(f.outputs.map((p) => p.label)).toEqual(['0', '2']);
  });
});

describe('B2 and B6: checks inside a loop keep the loop as a condition', () => {
  const f = summarise(`function f(int n) {
    for (int i = 0; i < n; i = i + 1) {
      require(tx.outputs[0].value == 1000);
      require(tx.outputs.length == 1);
      require(this.activeInputIndex == 0);
    }
    require(n >= 0);
  }`);

  it('conditions a fixed-index constraint on the loop running', () => {
    expect(constrained(output(f, '0'), 'value')[0].condition).toEqual(['the loop at line 2 runs at least once']);
  });

  it('folds neither the count nor the active index from inside a loop', () => {
    expect(f.outputCount).toMatchObject({ exact: null, max: null });
    expect(f.outputCount.otherBounds[0]).toMatchObject({ expression: 'tx.outputs.length == 1' });
    expect(f.activeInputIndex).toEqual({ kind: 'free' });
  });

  it('reports a loop row as the exact counter range, and lists the outputs a loop may not reach', () => {
    const g = summarise(`function f(int n) {
      require(tx.outputs.length <= 3);
      for (int i = 0; i < n; i = i + 1) { require(tx.outputs[i].value == 1000); }
    }`);
    const loop = g.outputs.find((p) => p.index.kind === 'loop')!;
    expect(loop.index).toEqual({ kind: 'loop', variable: 'i', offset: 0, from: '0', to: 'n', line: 3 });
    expect(constrained(loop, 'value')[0].condition).toBeUndefined();
    expect(g.outputs.filter((p) => p.index.kind === 'fixed').map((p) => p.label)).toEqual(['0', '1', '2']);
  });

  it('marks a counted-loop check on another index than counter + k as not analysed', () => {
    const g = summarise(`function f(int n) {
      for (int i = 0; i < n; i = i + 1) { require(tx.outputs[i * 2].value == 1000); }
      require(n >= 0);
    }`);
    expect(g.notAnalysed[0].reason).toMatch(/loop counter/);
  });

  it('puts the loop on a constraint inside a branch inside a loop', () => {
    const g = summarise(`function f(int n, bool b) {
      for (int i = 0; i < n; i = i + 1) { if (b) { require(tx.outputs[0].value == 7); } }
      require(n >= 0);
    }`);
    expect(constrained(output(g, '0'), 'value')[0].condition).toEqual(['b', 'the loop at line 2 runs at least once']);
  });
});

describe('B3: values are compared by their full canonical key', () => {
  it('does not merge two branches whose 32-byte literals share a prefix', () => {
    const f = summarise(`function f() {
      if (tx.inputs[0].nftCommitment == ${L1}) { require(tx.outputs[0].value == 1000); }
      if (tx.inputs[0].nftCommitment != ${L2}) { require(tx.outputs[0].value == 1000); }
    }`);
    expect(constrained(output(f, '0'), 'value').map((e) => e.condition?.length)).toEqual([1, 1]);
  });

  it('keeps both values of a variable assigned in a branch', () => {
    const f = summarise(`function f(bool flag) {
      bytes32 expected = ${L1};
      if (flag) { expected = ${L2}; }
      require(tx.outputs[0].nftCommitment == expected);
    }`);
    expect(constrained(output(f, '0'), 'nftCommitment').map((e) => e.condition)).toEqual([['flag'], ['!flag']]);
  });

  it('keeps contradicting branch conditions apart by key, and lists the check as unreachable', () => {
    const f = summarise(`function f() {
      if (tx.inputs[0].nftCommitment == ${L1}) {
        if (tx.inputs[0].nftCommitment != ${L1}) { require(tx.outputs[0].value == 1000); }
      }
      require(tx.outputs.length == 1);
    }`);
    expect(f.unreachable.map((u) => u.source.line)).toEqual([3]);
    expect(statusOf(output(f, '0'), 'value')).toEqual(['unconstrained']);
  });

  it('shows head and tail of a long literal in text, the whole literal in JSON', () => {
    const f = summarise(`function f() { require(tx.outputs[0].nftCommitment == ${L2}); }`);
    expect(constrained(output(f, '0'), 'nftCommitment')[0]).toMatchObject({
      value: `0x${'00'.repeat(8)}...${'00'.repeat(7)}02 (32 bytes)`,
    });
  });
});

describe('B4: the length of a projection is not the length of the field', () => {
  it('records .length of a split as a constraint on that part', () => {
    const f = summarise(`function f() { require(tx.outputs[0].nftCommitment.split(4)[1].length == 3); }`);
    expect(constrained(output(f, '0'), 'nftCommitment')[0]).toMatchObject({ projection: '[4:].length', value: '3' });
  });

  it('records .length of a slice as a constraint on that range', () => {
    const f = summarise(`function f() { require(tx.outputs[0].lockingBytecode.slice(1, 3).length == 2); }`);
    expect(constrained(output(f, '0'), 'lockingBytecode')[0]).toMatchObject({ projection: '[1:3].length' });
  });
});

describe('B5: the active input index is a value of its own', () => {
  it('does not confuse a function argument named A with the active input index', () => {
    const f = summarise(`function f(int A) {
      require(tx.outputs[A].value == 1000);
      require(tx.outputs[this.activeInputIndex].lockingBytecode == tx.inputs[this.activeInputIndex].lockingBytecode);
    }`);
    expect(output(f, 'A').index).toEqual({ kind: 'expression', expression: 'A' });
    expect(output(f, 'this.activeInputIndex').index).toEqual({ kind: 'activeRelative', offset: 0 });
  });

  it('renders the active input index under its own name only', () => {
    const f = summarise(
      `function f(int a) {
        require(tx.outputs[this.activeInputIndex + a].value == tx.inputs[this.activeInputIndex].value);
      }`,
    );
    expect(f.outputs[0].label).toEqual('this.activeInputIndex + a');
    expect(constrained(f.outputs[0], 'value')[0]).toMatchObject({ value: 'in[this.activeInputIndex].value' });
  });
});

describe('D1-D3: helpers deep, in loop conditions and in for-updates', () => {
  // h1 calls h2 ... calls h12, which checks out[0].value; every other helper checks v > 0 after the call
  const chain = Array.from({ length: 12 }, (_, i) =>
    i === 11
      ? 'function h12(int v) { require(tx.outputs[0].value == v); }'
      : `function h${i + 1}(int v) { h${i + 2}(v); require(v > 0); }`,
  ).join('\n');

  it('lists the checks of helpers nested deeper than 10 as not analysed, and the fields they read', () => {
    const f = summarizeString(`${chain}\ncontract T() { function f() { h1(1000); require(tx.outputs.length == 1); } }`)
      .functions[0];
    expect(f.accounting).toMatchObject({ checks: 13, analysed: 11, notAnalysed: 2, complete: true });
    expect(f.notAnalysed.some((n) => n.reason.includes('nested deeper than 10'))).toBe(true);
    expect(statusOf(output(f, '0'), 'value')).toEqual(['notAnalysed']);
  });

  it('evaluates a helper called in a do-while condition', () => {
    const helper = 'function chk(int i, int n) returns (bool) { require(tx.outputs[0].value == 1000); return i < n; }';
    const loop = (bound: string): FunctionSummary =>
      summarizeString(
        `${helper}\ncontract T() { function f() {
          int i = 0; do { i = i + 1; } while (chk(i, ${bound})); require(i > 0);
        } }`,
      ).functions[0];
    expect(loop('tx.outputs.length').notAnalysed.map((n) => n.source.text)).toContain(
      'require(tx.outputs[0].value == 1000);',
    );
    expect(constrained(output(loop('3'), '0'), 'value')[0]).toMatchObject({ value: '1000', strength: 'constant' });
  });

  it('executes a helper called in a for-update', () => {
    const f = summarizeString(`function bump(int i) returns (int) { require(tx.outputs[0].value == 1000); return i + 1; }
      contract T() { function f() { int s = 0; for (int i = 0; i < 2; i = bump(i)) { s = s + i; } require(s >= 0); } }`)
      .functions[0];
    expect(f.loops[0].handling).toEqual('unrolled');
    expect(constrained(output(f, '0'), 'value')[0]).toMatchObject({ value: '1000', strength: 'constant' });
  });

  it('registers a recursive call once, as not analysed', () => {
    const f = summarizeString(`function down(int x) returns (int) {
        require(x >= 0); int r = 0; if (x > 0) { r = down(x - 1); } return r;
      }
      contract T() { function f(int n) { require(down(n) == 0); } }`).functions[0];
    expect(f.notAnalysed.map((n) => n.reason)).toContain('recursive call, not followed');
    expect(f.accounting.complete).toBe(true);
  });
});

describe('D4: count checks not folded into a bound are printed', () => {
  it('prints != and conditional count checks verbatim', () => {
    const f = summarise(`function f(bool b) {
      require(tx.outputs.length != 2);
      if (b) { require(tx.inputs.length == 1); }
    }`);
    expect(f.outputCount.otherBounds.map((c) => c.expression)).toEqual(['tx.outputs.length != 2']);
    expect(f.inputCount.otherBounds[0]).toMatchObject({ expression: 'tx.inputs.length == 1', condition: ['b'] });
  });
});

describe('I1-I5: classification details', () => {
  it('I1: a self-comparison is not a constraint', () => {
    const f = summarise(`function f() { require(tx.outputs[0].value == tx.outputs[0].value); }`);
    expect(statusOf(output(f, '0'), 'value')).toEqual(['unconstrained']);
    expect(f.otherChecks[0]).toMatchObject({ note: 'always true' });
  });

  it('I2: inputs and outputs read only on a right-hand side or in a condition get a row', () => {
    const f = summarise(`function f() {
      if (tx.outputs[3].value > 10) { require(tx.outputs[0].value == tx.inputs[2].value); }
    }`);
    expect(input(f, '2').read).toEqual(['value']);
    expect(output(f, '3').read).toEqual(['value']);
  });

  it('I3: a field read by a check that was not analysed shows as not analysed', () => {
    const f = summarise(`function f(int n) {
      int s = 0;
      for (int i = 0; i < n; i = i + 1) { s = s + i; require(tx.outputs[0].value == s); }
      require(n >= 0);
    }`);
    expect(statusOf(output(f, '0'), 'value')).toEqual(['notAnalysed']);
  });

  it('I4: true || X does not hide X when X can fail', () => {
    const f = summarise(`function f() { require(true || tx.outputs[0].nftCommitment.split(4)[0] == 0x00000000); }`);
    expect(f.relations).toHaveLength(1);
  });

  it('I5: names an index built from more nested conditions than are split into cases', () => {
    const steps = ['a', 'b', 'c', 'd', 'e'].map((x) => `if (${x}) { k = k + 1; }`).join(' ');
    const f = summarise(`function f(bool a, bool b, bool c, bool d, bool e) {
      int k = 0; ${steps}
      require(tx.outputs[k].value == 1);
    }`);
    for (const p of f.outputs) expect(p.label).not.toMatch(/\?/);
    expect(Object.values(f.definitions).some((d) => d.includes('?'))).toBe(true);
  });
});

describe('I6: observations', () => {
  const ids = (f: FunctionSummary): string[] => f.observations.map((o) => o.id);

  it('raises output-shared-by-inputs for an output index chosen by an argument', () => {
    const f = summarise(`function f(int n) {
      require(tx.outputs[n].lockingBytecode == tx.inputs[this.activeInputIndex].lockingBytecode);
      require(tx.outputs[n].value == tx.inputs[this.activeInputIndex].value);
    }`);
    expect(ids(f)).toContain('output-shared-by-inputs');
  });

  it('raises output-shared-by-inputs for an output derived from in[0] without a pin', () => {
    const f = summarise(`function f() { require(tx.outputs[0].value == tx.inputs[0].value); }`);
    expect(ids(f)).toContain('output-shared-by-inputs');
  });

  it('raises output-shared-by-inputs for an output at this.activeInputIndex / 2', () => {
    const f = summarise(
      `function f() { require(tx.outputs[this.activeInputIndex / 2].value == tx.inputs[this.activeInputIndex].value); }`,
    );
    expect(ids(f)).toContain('output-shared-by-inputs');
  });

  it('does not let a self-comparison or another output suppress recreated-output-fields-unconstrained', () => {
    const f = summarise(`function f() {
      require(this.activeInputIndex == 0);
      require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
      require(tx.outputs[0].value == tx.outputs[0].value);
      require(tx.outputs[0].tokenAmount == tx.outputs[1].tokenAmount);
    }`);
    const observation = f.observations.find((o) => o.id === 'recreated-output-fields-unconstrained')!;
    expect(observation.details?.unconstrained).toEqual(['value', 'tokenCategory', 'nftCommitment']);
    expect(observation.details?.partlyConstrained).toEqual(['tokenAmount']);
  });

  it('raises category-only-input with != 0x beside it, and says when the width is unknown', () => {
    const f = summarise(`function f(bytes c) {
      require(tx.inputs[1].tokenCategory == c);
      require(tx.inputs[1].tokenCategory != 0x);
    }`);
    const observation = f.observations.find((o) => o.id === 'category-only-input')!;
    expect(observation.message).toMatch(/whose width the analysis cannot tell/);
  });
});

describe('F1: loop-carried variables other than the counter are not known inside a counted loop', () => {
  it('marks a check on an accumulated value as not analysed', () => {
    const f = summarise(`function f(int n) {
      int total = 0;
      for (int i = 0; i < n; i = i + 1) { total = total + tx.outputs[i].value; require(total < 5000); }
      require(total == tx.inputs[0].value);
    }`);
    expect(f.notAnalysed.map((n) => n.reason)).toEqual([
      expect.stringMatching(/depends on total, which changes from one iteration/),
      expect.stringMatching(/depends on total after the loop/),
    ]);
  });
});

describe('F2: compiler options', () => {
  const body = `function f(bytes32 category) {
    require(tx.outputs[0].tokenCategory != category);
    require(tx.inputs[1].tokenCategory == category);
  }`;
  const message = (f: FunctionSummary, id: string): string => f.observations.find((o) => o.id === id)!.message;

  it('states the width of a used function argument as checked when types are enforced', () => {
    const f = summarise(body);
    expect(message(f, 'category-exclusion-only')).toMatch(/a value of 32 bytes/);
    expect(message(f, 'category-only-input')).toMatch(/a bare category of 32 bytes/);
  });

  it('states it as declared, not checked, when types are not enforced', () => {
    const f = summarise(body, { enforceFunctionParameterTypes: false });
    expect(message(f, 'category-exclusion-only')).toMatch(/declared as bytes32 \(a width the VM does not check\)/);
  });

  it('always states a constructor parameter width as declared', () => {
    const f = summarise(`function f() { require(tx.inputs[1].tokenCategory == category); }`, {}, 'bytes32 category');
    expect(message(f, 'category-only-input')).toMatch(/declared as bytes32/);
  });

  it('includes the injected locktime guard only when it is enforced', () => {
    const code = `function f() { require(tx.locktime > 5); }`;
    expect(summarise(code).timeChecks).toHaveLength(2);
    expect(summarise(code, { enforceLocktimeGuard: false }).timeChecks).toHaveLength(1);
  });
});

describe('F6: folding never makes a failing expression look stronger', () => {
  it('does not fold an out-of-range split', () => {
    const f = summarise(`function f() { bytes data = 0x0102; require(tx.outputs[0].nftCommitment == data.split(5)[0]); }`);
    const entry = constrained(output(f, '0'), 'nftCommitment')[0] as ConstrainedEntry & { value: string };
    expect(entry.value).toEqual('0x0102.split(5)[0]');
    expect(entry.strength).toEqual('constant');
  });

  it('keeps a can-fail operand of && with false', () => {
    const f = summarise(
      `function f(bool b) { if (b) { require(false && tx.outputs[0].nftCommitment.split(2)[0] == 0x0000); } }`,
    );
    expect(entries(output(f, '0'), 'nftCommitment')).toHaveLength(1);
  });
});
