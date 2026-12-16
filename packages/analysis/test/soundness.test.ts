// Regression tests for the soundness review: one block per finding. Each states what the summary must not claim,
// and what it says instead. The VM-differential test (vm-differential.test.ts) runs the same shapes on the VM.
import {
  Check,
  ConstrainedEntry,
  FunctionSummary,
  renderSummaryText,
  summarizeString,
  SummaryOptions,
} from '../src/index.js';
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
    expect(constrained(output(f, '0'), 'value')[0]).toMatchObject({ condition: ['0 < n'], loops: [2] });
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
    expect(loop.index).toMatchObject({ kind: 'loop', variable: 'i', offset: 0, from: '0', to: 'n', line: 3 });
    expect(constrained(loop, 'value')[0].condition).toBeUndefined();
    // the outputs below the bound are not claimed unconstrained: the loop row may reach them
    expect(g.unmentionedOutputs).toEqual([{ from: 0, to: 2, mayBeSameAs: ['i'] }]);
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
    expect(constrained(output(g, '0'), 'value')[0].condition).toEqual(['b', '0 < n']);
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
    expect(f.outputs).toEqual([]);
    expect(f.unmentionedOutputs).toEqual([{ from: 0, to: 0 }]);
  });

  it('shows head and tail of a long literal in text, the whole literal in JSON', () => {
    const code = `contract T() { function f() { require(tx.outputs[0].nftCommitment == ${L2}); } }`;
    const summary = summarizeString(code);
    expect(constrained(output(summary.functions[0], '0'), 'nftCommitment')[0]).toMatchObject({ value: L2 });
    expect(renderSummaryText(summary)).toContain(`0x${'00'.repeat(8)}...${'00'.repeat(7)}02 (32 bytes)`);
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
    expect(output(f, 'A').index).toMatchObject({ kind: 'expression', expression: 'A', term: { t: 'parameter', name: 'A' } });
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
    const symbolic = loop('tx.outputs.length');
    expect(symbolic.notAnalysed.map((n) => n.source.text)).toContain('require(tx.outputs[0].value == 1000);');
    expect(symbolic.accounting.complete).toBe(true);
    expect(constrained(output(loop('3'), '0'), 'value')[0]).toMatchObject({ value: '1000', strength: 'constant' });
  });

  it('executes a helper called in a for-update', () => {
    const f = summarizeString(`function bump(int i) returns (int) { require(tx.outputs[0].value == 1000); return i + 1; }
      contract T() { function f() { int s = 0; for (int i = 0; i < 2; i = bump(i)) { s = s + i; } require(s >= 0); } }`)
      .functions[0];
    expect(f.loops[0].handling).toEqual('unrolled');
    expect(constrained(output(f, '0'), 'value')[0]).toMatchObject({ value: '1000', strength: 'constant' });
    const g = summarizeString(`function bump(int i) returns (int) { require(tx.outputs[0].value == 1000); return i + 1; }
      contract T() { function f() { int s = 0;
        for (int i = 0; i < tx.outputs.length; i = bump(i)) { s = s + i; } require(s >= 0); } }`).functions[0];
    expect(g.loops[0].handling).toEqual('dataDependent');
    expect(g.accounting).toMatchObject({ notAnalysed: 2, complete: true });
  });

  it('reads within(x, low, high) as low <= x < high', () => {
    const f = summarise('function f() { require(within(tx.outputs[0].value, 1000, 5000)); }');
    expect(constrained(output(f, '0'), 'value').map((e) => [e.operator, 'value' in e ? e.value : ''])).toEqual([
      ['>=', '1000'],
      ['<', '5000'],
    ]);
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

describe('R2-1: nested loops', () => {
  it('conditions a check in an inner loop on that loop running for the outer index', () => {
    const f = summarise(`function f() {
      for (int i = 0; i < tx.outputs.length; i++) { for (int j = 0; j < i; j++) { require(tx.outputs[i].value == 1000); } }
    }`);
    const row = f.outputs.find((p) => p.index.kind === 'loop')!;
    expect(constrained(row, 'value')[0]).toMatchObject({ condition: ['0 < i'], conditionTerms: [expect.anything()] });
  });

  it('does not quantify over a loop whose range depends on an enclosing counter', () => {
    const f = summarise(`function f(int n) {
      for (int i = 0; i < n; i++) { for (int j = i; j < tx.outputs.length; j++) {
        require(tx.outputs[j].tokenCategory == 0x); } }
      require(n >= 0);
    }`);
    expect(f.outputs.some((p) => p.index.kind === 'loop')).toBe(false);
    expect(f.notAnalysed[0].reason).toMatch(/range of the loop at line 2 depends on an enclosing loop/);
  });

  it('lists a fixed-index check as not analysed when whether its loop runs depends on an outer counter', () => {
    const f = summarise(`function f() {
      for (int i = 0; i < tx.outputs.length; i++) { for (int j = 0; j < i; j++) {
        require(tx.outputs[0].tokenCategory == 0x); } }
    }`);
    expect(f.notAnalysed[0].reason).toMatch(/whether the loop at line 2 runs depends on an enclosing loop/);
  });

  it('never renders a variable that is out of scope', () => {
    const f = summarise(`function f(int n) {
      for (int i = 0; i < n; i++) { for (int j = 0; j < 2 * n; j++) {
        require(tx.outputs[j].value == 1000); require(tx.outputs[0].tokenAmount == 0); } }
    }`);
    const texts = JSON.stringify([f.outputs, f.relations, f.otherChecks]);
    expect(texts).not.toMatch(/"(from|to)":"[^"]*\bi\b/);
    expect(constrained(output(f, '0'), 'tokenAmount')[0].condition).toEqual(['0 < n', '0 < (2 * n)']);
  });
});

describe('R2-2 and R2-3: casts', () => {
  const entry = (f: FunctionSummary, label: string, field: string): ConstrainedEntry =>
    constrained(output(f, label), field)[0];

  it('reports a comparison through a cast as a constraint on the cast value', () => {
    const f = summarise(`function f() {
      require(bool(tx.outputs[0].tokenAmount) == true);
      require(int(tx.outputs[1].nftCommitment) == 5);
      require(int(bool(tx.outputs[2].value)) == 1);
      require(bytes(tx.outputs[3].tokenAmount).length == 1);
    }`);
    expect(entry(f, '0', 'tokenAmount')).toMatchObject({
      projection: 'bool()',
      projectionSteps: [{ kind: 'cast', cast: { opcode: 'OP_0NOTEQUAL', injective: false } }],
    });
    expect(entry(f, '1', 'nftCommitment')).toMatchObject({
      projection: 'int()',
      projectionSteps: [{ kind: 'cast', cast: { opcode: 'OP_BIN2NUM' } }],
    });
    expect(entry(f, '2', 'value').projection).toEqual('int(bool())');
    expect(entry(f, '3', 'tokenAmount').projection).toEqual('bytes().length');
  });

  it('gives copiedFromInput only for the bare field on both sides', () => {
    const f = summarise(`function f() {
      require(int(tx.outputs[0].nftCommitment) == int(tx.inputs[0].nftCommitment));
      require(tx.outputs[1].nftCommitment == bytes(int(tx.inputs[0].nftCommitment)));
      require(tx.outputs[2].nftCommitment == tx.inputs[0].nftCommitment);
    }`);
    expect(entry(f, '0', 'nftCommitment').strength).toEqual('expression');
    expect(entry(f, '1', 'nftCommitment').strength).toEqual('expression');
    expect(entry(f, '2', 'nftCommitment')).toMatchObject({ strength: 'copiedFromInput', copiedFrom: '0' });
    expect(
      renderSummaryText(
        summarizeString(
          `contract T() { function f() {
            require(tx.outputs[1].nftCommitment == bytes(int(tx.inputs[0].nftCommitment))); } }`,
        ),
      ),
    ).not.toMatch(/undefined/);
  });
});

describe('R2-4: no output proportional to a literal', () => {
  it('summarises a large output-count bound as a range', () => {
    const f = summarise(`function f() { require(tx.outputs.length <= 150000); require(tx.outputs[3].value == 1); }`);
    expect(f.unmentionedOutputs).toEqual([
      { from: 0, to: 2 },
      { from: 4, to: 149999 },
    ]);
    expect(JSON.stringify(f).length).toBeLessThan(5000);
  });
});

describe('rows of one output under several index expressions', () => {
  it('keys rows by the normalised index, using the pin', () => {
    const f = summarise(`function f() {
      require(this.activeInputIndex == 0); require(tx.outputs[0].value == 1000);
      require(tx.outputs[this.activeInputIndex].lockingBytecode == tx.inputs[0].lockingBytecode);
      require(tx.outputs[this.activeInputIndex + 1].value == 1);
      require(tx.outputs[1 + this.activeInputIndex].tokenCategory == 0x);
    }`);
    expect(f.outputs.map((p) => p.label)).toEqual(['0', '1']);
    expect(statusOf(output(f, '0'), 'value')).toEqual(['constrained']);
    expect(statusOf(output(f, '1'), 'tokenCategory')).toEqual(['constrained']);
  });

  it('says when two positions may be the same output', () => {
    const f = summarise(
      `function f() { require(tx.outputs[this.activeInputIndex].value == 1000);
        require(tx.outputs[0].tokenCategory == 0x); }`,
    );
    expect(output(f, '0').mayBeSameAs).toEqual(['this.activeInputIndex']);
    expect(entries(output(f, '0'), 'value')).toEqual([{ status: 'unconstrained', checkedAt: ['this.activeInputIndex'] }]);
  });
});

describe('observations on reasonable code', () => {
  const ids = (f: FunctionSummary): string[] => f.observations.map((o) => o.id);

  it('does not raise recreated-output-fields-unconstrained for a bounded value and an argument another check fixes', () => {
    const f = summarise(`function f(int newState) {
      require(this.activeInputIndex == 0);
      require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
      require(tx.outputs[0].value >= tx.inputs[0].value);
      require(tx.outputs[0].tokenCategory == tx.inputs[0].tokenCategory);
      require(tx.outputs[0].tokenAmount == tx.inputs[0].tokenAmount);
      require(tx.outputs[0].nftCommitment == bytes(newState));
      require(newState == int(tx.inputs[0].nftCommitment) + 1);
    }`);
    expect(ids(f)).toEqual([]);
  });

  it('does not raise category-exclusion-only for an exclusion through the category id', () => {
    const f = summarise(`function f() { require(tx.outputs[1].tokenCategory.split(32)[0] != c); }`, {}, 'bytes32 c');
    expect(ids(f)).toEqual([]);
  });
});

describe('several checks on one field', () => {
  it('reports every check on a field together on its row', () => {
    const f = summarise(`function f(bool b) {
      if (b) { require(tx.outputs[0].value == 1000); }
      require(tx.outputs[0].value >= 546);
    }`);
    expect(constrained(output(f, '0'), 'value').map((e) => [e.operator, 'value' in e ? e.value : '', e.condition])).toEqual([
      ['==', '1000', ['b']],
      ['>=', '546', undefined],
    ]);
  });
});

describe('R3-1: this.age', () => {
  const lock = (operand: string): Check =>
    summarise(`function f(int m) { require(this.age >= ${operand}); require(m >= 0); }`).timeChecks[0];

  it('reports what OP_CHECKSEQUENCEVERIFY enforces for a literal operand', () => {
    expect(lock('10').sequenceLock).toEqual({ kind: 'relative', type: 'blocks', minimum: 10, operandValid: true });
    expect(lock('4194314').sequenceLock).toEqual({
      kind: 'relative',
      type: 'time',
      minimum: 10,
      seconds: 5120,
      operandValid: true,
    });
    expect(lock('65541').sequenceLock).toEqual({ kind: 'relative', type: 'blocks', minimum: 5, operandValid: false });
    expect(lock('2147483648').sequenceLock).toEqual({ kind: 'disabled' });
  });

  it('does not cover an operand that is not a literal or constant, and flags invalid operands', () => {
    expect(lock('m').sequenceLock?.kind).toEqual('notCovered');
    const f = summarise('function f() { require(this.age >= 65541); require(this.age >= 2147483648); }');
    expect(f.observations.map((o) => o.id)).toEqual(['sequence-lock-operand', 'sequence-lock-operand']);
  });
});

const checksOnSymbolicIndices = (n: number): string =>
  Array.from({ length: n }, (_, i) => `require(tx.outputs[n * ${i + 2}].value == ${i});`).join(' ');

describe('fourth review: output that could mislead', () => {
  it('N05: a negative or over-long this.age operand always fails', () => {
    const lock = (operand: string): Check => summarise(`function f() { require(this.age >= ${operand}); }`).timeChecks[0];
    expect(lock('-1').sequenceLock).toEqual({ kind: 'fails' });
    expect(lock('549755813888').sequenceLock).toEqual({ kind: 'fails' });
  });

  it('N12: a capped list of positions says how many more there are', () => {
    const f = summarise(`function f(int n) { ${checksOnSymbolicIndices(15)} }`);
    expect(f.outputs[0].mayBeSameAs).toHaveLength(10);
    expect(f.outputs[0].mayBeSameAsMore).toEqual(4);
  });

  it('N13: a not-analysed check reached through several call paths counts them', () => {
    const f = summarizeString(
      `function deep(int v) { require(tx.outputs[0].value == v); }
      function mid(int v) { deep(v); deep(v + 1); require(v > 0); }
      contract T() { function f() { mid(1); require(tx.outputs.length == 1); } }`,
      { maxCallDepth: 1 },
    ).functions[0];
    expect(f.notAnalysed).toHaveLength(1);
    expect(f.notAnalysed[0].occurrences).toEqual(2);
  });

  it('N17: a loop does not cover the remaining outputs when its checks have conditions', () => {
    const f = summarise(
      `function f(bool b) { for (int i = 0; i < tx.outputs.length; i++) {
        if (b) { require(tx.outputs[i].value == 1000); } } }`,
    );
    expect(f.furtherOutputs.kind).toEqual('unconstrained');
  });

  it('R4-1: a check whose helper runs out of budget is not analysed, and the summary says so', () => {
    const helpers = Array.from({ length: 4 }, (_, i) =>
      i === 3
        ? 'function h4(int x) returns (int) { return x + 1; }'
        : `function h${i + 1}(int x) returns (int) { int r = 0;
          if (x > 5) { r = h${i + 2}(x - 1); } else { r = h${i + 2}(x + 1); } return r + 1; }`,
    ).join('\n');
    const code = `${helpers}\ncontract T() { function f(int a) { if (h1(a) > 3) { require(tx.outputs[0].value == h1(a)); }
      else { require(tx.outputs[0].value == 1000); } } }`;
    const full = summarizeString(code).functions[0];
    expect(full.budgetExceeded).toBe(false);
    for (const budget of [1, 5, 10, 20, 40]) {
      const f = summarizeString(code, { analysisBudget: budget }).functions[0];
      expect(f.budgetExceeded).toBe(true);
      expect(f.unreachable).toEqual([]);
      expect(f.notAnalysed.map((n) => n.reason)).toContain('analysis budget exceeded');
      expect(JSON.stringify(f.outputs)).not.toMatch(/true/);
    }
    expect(renderSummaryText(summarizeString(code, { analysisBudget: 5 }))).toMatch(/ANALYSIS BUDGET EXCEEDED/);
  });

  it('rejects a budget that is not a positive integer', () => {
    for (const analysisBudget of [0, -1, 1.5, Number.NaN, 2_000_000]) {
      expect(() => summarise('function f() { require(tx.outputs[0].value == 1); }', { analysisBudget })).toThrow(
        /analysisBudget must be/,
      );
    }
  });
});

describe('fifth review', () => {
  it('X17: a check in flight when the clock runs out is not recorded', () => {
    const code = `function h(int x) returns (int) { int r = x; r = r + 1; return r; }
      contract T() { function f() { require(tx.outputs[0].value == 5 && h(1) > 0); require(tx.outputs[1].value == 7); } }`;
    // reads: the deadline, the first require, then the statements of h: the clock runs out at h's second statement
    let reads = 0;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => (++reads <= 3 ? 0 : 1e15));
    try {
      const f = summarizeString(code).functions[0];
      expect(f.budgetExceeded).toBe(true);
      const all = f.outputs.flatMap((p) => p.fields.flatMap((x) => x.entries));
      expect(all.filter((e) => e.status === 'constrained')).toEqual([]);
      expect(f.notAnalysed.map((n) => n.source.text)).toEqual([
        'require(tx.outputs[0].value == 5 && h(1) > 0);',
        'require(tx.outputs[1].value == 7);',
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it('X19: a key compared with a constant only under a condition is an argument', () => {
    const f = summarise(
      `function f(sig s, pubkey pk, bool flag) { if (flag) { require(hash160(pk) == pkh); } require(checkSig(s, pk)); }`,
      {},
      'bytes20 pkh',
    );
    expect(f.signatures[0].keyOrigin).toEqual('argument');
  });

  it('X01, X03: a division by zero and an out-of-range split are not folded', () => {
    const f = summarise('function f(int a) { int z = 0; require(tx.outputs[0].value == 1000 + 7 / z); }');
    expect(constrained(output(f, '0'), 'value')[0]).toMatchObject({ value: '1000 + (7 / 0)' });
    const g = summarise(`function f() { bytes d = 0x0102;
      if (d.split(5)[0].length == 2) { require(tx.outputs[0].value == 1); } else { require(tx.outputs[0].value == 2); } }`);
    expect(g.unreachable).toEqual([]);
  });

  it('X18: a check in a loop whose bound is unknown is not analysed', () => {
    const code = `function n() returns (int) { return 3; }
      contract T() { function f() {
        for (int i = 0; i < n(); i = i + 1) { require(tx.outputs[i].value == 7); }
        require(tx.outputs[3].value == 9); } }`;
    const f = summarizeString(code, { maxCallDepth: 0 }).functions[0];
    expect(f.notAnalysed.map((n) => n.source.text)).toEqual(['require(tx.outputs[i].value == 7);']);
    expect(f.notAnalysed[0].reason).toMatch(/depth/);
    expect(f.outputs.map((p) => p.index)).toEqual([{ kind: 'fixed', index: 3 }]);
  });

  it('W5: a for loop whose init runs out of budget leaves its body not analysed, and accounting complete', () => {
    const code = `function burn(int k) returns (int) { int r = k; r = r + 1; r = r - 1; return r; }
      contract T() { function f(int a) { int n = 0;
        for (int i = burn(a); n > 5; i = i + 1) { require(tx.outputs[0].value == 1); }
        require(tx.outputs[1].value == a); } }`;
    for (let budget = 1; budget <= 60; budget++) {
      const f = summarizeString(code, { analysisBudget: budget }).functions[0];
      expect(f.accounting.complete).toBe(true);
    }
    // at budget 5 the budget runs out inside burn, in the init: the condition is a constant, but it is decided after
    // the budget ran out, so it is not trusted
    const cut = summarizeString(code, { analysisBudget: 5 }).functions[0];
    expect(cut.unreachable).toEqual([]);
    expect(cut.notAnalysed.map((n) => [n.source.text, n.reason])).toEqual([
      ['require(tx.outputs[0].value == 1);', 'analysis budget exceeded'],
      ['require(tx.outputs[1].value == a);', 'analysis budget exceeded'],
    ]);
    const full = summarizeString(code).functions[0];
    expect(full.unreachable.map((u) => u.source.text)).toEqual(['require(tx.outputs[0].value == 1);']);
  });

  it('R4-1b: a branch whose condition runs out of budget counts as one control path', () => {
    const code = `function h(int x) returns (int) { int r = x; r = r + 1; r = r + 1; return r; }
      contract T() { function f(int a) {
        if (h(a) > 3) { require(tx.outputs[0].value == 1); } else { require(tx.outputs[0].value == 2); } } }`;
    const f = summarizeString(code, { analysisBudget: 3 }).functions[0];
    expect(f.budgetExceeded).toBe(true);
    expect(f.controlPaths).toEqual('1');
    expect(summarizeString(code).functions[0].controlPaths).toEqual('2');
  });

  it("names a value after the contract's own local, not a helper's", () => {
    const f = summarizeString(`function chk(int v) { int r = v; require(tx.outputs[0].value == r); }
      contract T() { function f() { int amount = tx.inputs[0].value - 1000; chk(amount);
        require(tx.outputs[1].value == amount); } }`).functions[0];
    expect(Object.keys(f.definitions)).toEqual(['amount']);
    expect(constrained(output(f, '0'), 'value')[0]).toMatchObject({ value: 'amount' });
  });

  it('a value rebuilt when a branch value in its index is split keeps its name', () => {
    const f = summarise(`function f(bool x) { int k = 0; if (x) { k = 1; }
      int amount = tx.inputs[k].value - 1000; require(tx.outputs[0].value == amount); }`);
    expect(f.definitions).toEqual({ amount: 'in[1].value - 1000', 'amount#2': 'in[0].value - 1000' });
  });
});
