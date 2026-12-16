import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  FunctionDefinitionNode,
  Node,
  parseAndCheckFile,
  parseAndCheckString,
  RequireNode,
  TimeOpNode,
} from 'cashc/dist/frontend.js';
import { ContractSummary, FieldEntry, summarizeFile, summarizeString } from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));

function cashFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return ['lib', 'invalid'].includes(entry.name) ? [] : cashFiles(full);
    // files that only hold imported constants and functions have no contract to summarise
    return entry.name.endsWith('.cash') && /^\s*contract\s/m.test(fs.readFileSync(full, 'utf8')) ? [full] : [];
  });
}

// The test oracle, deliberately a different implementation from the analysis (which uses cashc's AstTraversal in
// occurrences.ts): a plain walk over every property of every AST node, counting each require and time check, and
// expanding a call of a user function into that function's body at each call site (as cashc inlines them). A call
// of a function already being expanded (recursion) counts as one check.
function countChecks(node: unknown, expanding: FunctionDefinitionNode[]): number {
  if (Array.isArray(node)) return node.reduce((sum: number, x) => sum + countChecks(x, expanding), 0);
  if (!(node instanceof Node)) return 0;
  let count = node instanceof RequireNode || node instanceof TimeOpNode ? 1 : 0;
  for (const [property, value] of Object.entries(node)) {
    // the symbol links back to definitions; a folded constant's definition holds no checks
    if (property === 'symbol' || property === 'constant' || property === 'location') continue;
    count += countChecks(value, expanding);
  }
  const definition = calledDefinition(node);
  if (definition) count += expanding.includes(definition) ? 1 : countChecks(definition.body, [...expanding, definition]);
  return count;
}

function calledDefinition(node: Node): FunctionDefinitionNode | undefined {
  if (node.constructor.name !== 'FunctionCallNode') return undefined;
  const definition = (node as unknown as { identifier: { symbol?: { definition?: unknown } } }).identifier.symbol
    ?.definition;
  return definition instanceof FunctionDefinitionNode ? definition : undefined;
}

function staticCheckCounts(ast: { contract?: { functions: FunctionDefinitionNode[] } }): Map<string, number> {
  return new Map(ast.contract!.functions.map((f) => [f.name, countChecks(f.body, [f])]));
}

const fileCounts = (file: string): Map<string, number> =>
  staticCheckCounts(parseAndCheckFile(file, { warningListener: () => undefined }).ast);

// Every check is analysed, not analysed or unreachable, each listed with its source; field entries are one of the
// three statuses
function expectSoundShape(summary: ContractSummary, file: string): void {
  const oracle = fileCounts(file);
  for (const f of summary.functions) {
    const a = f.accounting;
    expect(a.checks, `${f.name}: static count`).toEqual(oracle.get(f.name));
    expect(a.analysed + a.notAnalysed + a.unreachable).toEqual(a.checks);
    expect(a.complete).toBe(true);
    expect(f.notAnalysed).toHaveLength(a.notAnalysed);
    expect(f.unreachable).toHaveLength(a.unreachable);
    for (const check of [...f.notAnalysed, ...f.unreachable]) expect(check.source.line).toBeGreaterThan(0);
    const entries: FieldEntry[] = [...f.inputs, ...f.outputs].flatMap((p) => p.fields.flatMap((field) => field.entries));
    for (const entry of entries) expect(['constrained', 'unconstrained', 'notAnalysed']).toContain(entry.status);
    for (const p of [...f.inputs, ...f.outputs]) {
      for (const field of p.fields) {
        // `unconstrained` is only ever the sole entry of a field
        if (field.entries.some((e) => e.status === 'unconstrained')) expect(field.entries).toHaveLength(1);
      }
    }
  }
}

describe('check accounting', () => {
  it.each(cashFiles(path.join(here, 'fixtures')).map((file) => [path.relative(here, file), file]))(
    'holds for %s',
    (_name, file) => {
      expectSoundShape(summarizeFile(file), file);
    },
  );
});

// Robustness: every contract already in the repository is summarised without an error and the accounting holds
describe('robustness on the repository contracts', () => {
  const repository = path.resolve(here, '../../..');
  const files = [
    ...cashFiles(path.join(repository, 'packages/cashc/test/valid-contract-files')),
    ...fs
      .readdirSync(path.join(repository, 'examples'))
      .filter((f) => f.endsWith('.cash'))
      .map((f) => path.join(repository, 'examples', f)),
  ];

  it('finds the contracts', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it.each(files.map((file) => [path.relative(repository, file), file]))('summarises %s', (_name, file) => {
    expectSoundShape(summarizeFile(file), file);
  });
});

// Hand-counted constructs: a helper `h` (one require) or `hb` (one require) reached through every position an
// expression can take. The expected count is written by hand, and both the oracle and the summary must agree.
describe('check accounting on hand-counted constructs', () => {
  const helpers = `function h(int i) returns (int) { require(tx.outputs[i].value == 1000 + i); return i; }
function hb(int i) returns (bool) { require(tx.outputs[i].tokenCategory == 0x); return true; }`;
  const cases: Array<[name: string, body: string, expected: number]> = [
    ['for-init', 'for (int i = h(0); i < 2; i = i + 1) { require(i >= 0); }', 2],
    ['for-condition', 'for (int i = 0; i < h(1); i = i + 1) { require(i >= 0); }', 2],
    ['for-update', 'for (int i = 0; i < 2; i = i + h(1)) { require(i >= 0); }', 2],
    [
      'for-update of a loop evaluated symbolically',
      'for (int i = 0; i < data.length; i = i + h(1)) { require(i >= 0); }',
      2,
    ],
    [
      'do-while condition of a loop evaluated symbolically',
      'int w = 0; do { w = w + 1; } while (w < h(data.length)); require(w > 0);',
      2,
    ],
    ['while condition', 'int w = 0; while (hb(3)) { w = w + 1; if (w > 0) { w = 0 - 100; } } require(w < 0);', 2],
    ['do-while condition', 'int w = 0; do { w = w + 1; } while (w < h(4)); require(w > 0);', 2],
    ['if condition', 'if (hb(5)) { require(tx.outputs[0].value == 1); } require(tx.outputs.length > 0);', 3],
    ['output index', 'require(tx.outputs[h(6)].tokenAmount == 0);', 2],
    ['split bound', 'bytes a, bytes b = data.split(h(7)); require(a.length + b.length >= 0);', 2],
    ['slice bounds', 'bytes s = data.slice(h(8), h(9)); require(s.length >= 0);', 3],
    ['time-check argument', 'require(tx.time >= h(11));', 2],
    ['|| operand', 'require(bytes(h(12)) == 0x0c || hb(13));', 3],
    ['multisig array', 'require(checkMultiSig([sig(data)], [pubkey(bytes(h(14)))]));', 2],
    ['nested helper arguments', 'require(h(h(1)) >= 0);', 3],
    ['helper twice', 'require(h(1) + h(2) >= 0);', 3],
    ['void helper statement', 'v(1); require(tx.outputs.length > 0);', 4],
    ['this.age and tx.time', 'require(this.age >= 10); require(tx.time >= 500000000);', 2],
    ['console.log argument', 'console.log(data); require(tx.outputs.length > 0);', 1],
    ['branch on both sides', 'if (data.length > 1) { require(h(1) > 0); } else { require(hb(2)); }', 4],
    ['recursion', 'require(r(3) >= 0);', 3],
    ['unrolled loop with helper', 'for (int i = 0; i < 3; i = i + 1) { require(h(i) >= 0); }', 2],
  ];
  const extra = `function v(int i) { require(i > 0); require(h(i) > 0); }
function r(int x) returns (int) { require(x >= 0); int y = 0; if (x > 0) { y = r(x - 1); } return y; }`;

  it.each(cases)('%s', (_name, body, expected) => {
    const code = `${helpers}\n${extra}\ncontract T() { function f(bytes data) { ${body} } }`;
    const oracle = staticCheckCounts(parseAndCheckString(code, { warningListener: () => undefined }).ast);
    expect(oracle.get('f')).toEqual(expected);
    const f = summarizeString(code).functions[0];
    expect(f.accounting).toMatchObject({ checks: expected, complete: true });
    expect(f.accounting.analysed + f.accounting.notAnalysed + f.accounting.unreachable).toEqual(expected);
  });
});
