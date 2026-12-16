// Pathological inputs: each is summarised within a time limit, with a bounded output, and never throws. What the
// analysis does not finish is listed as not analysed ("analysis budget exceeded"), never dropped.
import { renderSummaryText, summarizeString, SummaryOptions } from '../src/index.js';

const contract = (body: string, params = '', pre = ''): string => `${pre}\ncontract T(${params}) { ${body} }`;
const bools = (n: number): string => Array.from({ length: n }, (_, i) => `bool b${i}`).join(', ');
const repeat = (n: number, statement: (i: number) => string): string =>
  Array.from({ length: n }, (_, i) => statement(i)).join(' ');
const ifs = (n: number, assignment: (i: number) => string): string => repeat(n, (i) => `if (b${i}) { ${assignment(i)} }`);
const nested = (bounds: number[], body: string): string =>
  bounds.reduceRight((inner, bound, k) => `for (int i${k} = 0; i${k} < ${bound}; i${k}++) { ${inner} }`, body);
const fanOut = (depth: number): string =>
  repeat(depth, (i) =>
    i === depth - 1
      ? `function h${i}(int v) { require(tx.outputs[0].value >= v); }`
      : `function h${i}(int v) { h${i + 1}(v); h${i + 1}(v + 1); h${i + 1}(v + 2); require(v >= 0); }`,
  );

const cases: Array<[name: string, code: string, options?: SummaryOptions]> = [
  [
    '24 sequential ifs on one value',
    contract(
      `function f(${bools(24)}) { int v = 0; ${ifs(24, (i) => `v = v + ${i + 1};`)} require(tx.outputs[0].value == v); }`,
    ),
  ],
  [
    '30 sequential ifs on one index',
    contract(`function f(${bools(30)}) { int i = 0; ${ifs(30, () => 'i = i + 1;')} require(tx.outputs[i].value == 1000); }`),
  ],
  [
    'a value doubled 60 times',
    contract(`function f(int a) { int x = a; ${'x = x + x; '.repeat(60)} require(tx.outputs[0].value == x); }`),
  ],
  [
    '64 x 64 x 16 unrolled iterations',
    contract(`function f() { ${nested([64, 64, 16], 'require(tx.outputs[i0].value != i1 + i2);')} }`),
  ],
  [
    'a helper fan-out of 3^9 call sites',
    `${fanOut(9)}\ncontract T() { function f() { h0(0); require(tx.outputs.length > 0); } }`,
  ],
  [
    '300 checks on distinct symbolic indices',
    contract(`function f(int n) { ${repeat(300, (i) => `require(tx.outputs[n * ${i + 2}].value == ${i});`)} }`),
  ],
  [
    'an output count bound of 2,000,000',
    contract('function f() { require(tx.outputs.length <= 2000000); require(tx.outputs[0].value == 1); }'),
  ],
  ['a 20,000-byte literal', contract(`function f() { require(tx.outputs[0].lockingBytecode != 0x${'ab'.repeat(20000)}); }`)],
];

describe('pathological inputs', () => {
  it.each(cases)('%s', (_name, code, options) => {
    const start = Date.now();
    const summary = summarizeString(code, options);
    const text = renderSummaryText(summary);
    expect(Date.now() - start).toBeLessThan(5000);
    // bounded by the analysis budget, not by any literal in the source
    expect(JSON.stringify(summary).length).toBeLessThan(1_000_000);
    expect(text.length).toBeLessThan(400_000);
    const a = summary.functions[0].accounting;
    expect(a).toMatchObject({ complete: true });
    expect(a.analysed + a.notAnalysed + a.unreachable).toEqual(a.checks);
  });

  it('lists what it did not finish as not analysed, with the reason, and the budget is configurable', () => {
    const code = contract(`function f() { ${nested([50, 50], 'require(tx.outputs[i0].value != i1);')} }`);
    const f = summarizeString(code).functions[0];
    expect(f.notAnalysed.map((n) => n.reason)).toContain('analysis budget exceeded');
    expect(summarizeString(code, { analysisBudget: 100_000 }).functions[0].notAnalysed).toEqual([]);
  }, 30_000);
});
