import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  AstTraversal,
  FunctionCallNode,
  FunctionDefinitionNode,
  Node,
  parseAndCheckFile,
  RequireNode,
  TimeOpNode,
} from 'cashc/dist/frontend.js';
import { ContractSummary, FieldEntry, summarizeFile } from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));

function cashFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return ['lib', 'invalid'].includes(entry.name) ? [] : cashFiles(full);
    // files that only hold imported constants and functions have no contract to summarise
    return entry.name.endsWith('.cash') && /^\s*contract\s/m.test(fs.readFileSync(full, 'utf8')) ? [full] : [];
  });
}

// The test oracle, written independently of the analysis: every require and time check of a function, counted once
// per call site of the helper it sits in (as cashc inlines them); a recursive call counts as one check
class CheckCounter extends AstTraversal {
  count = 0;

  constructor(private readonly stack: FunctionDefinitionNode[]) {
    super();
  }

  visitRequire(node: RequireNode): Node {
    this.count++;
    return super.visitRequire(node);
  }

  visitTimeOp(node: TimeOpNode): Node {
    this.count++;
    return super.visitTimeOp(node);
  }

  visitFunctionCall(node: FunctionCallNode): Node {
    super.visitFunctionCall(node);
    const definition = node.identifier.symbol?.definition;
    if (!(definition instanceof FunctionDefinitionNode)) return node;
    if (this.stack.includes(definition)) {
      this.count++;
      return node;
    }
    const inner = new CheckCounter([...this.stack, definition]);
    inner.visit(definition.body);
    this.count += inner.count;
    return node;
  }
}

function staticCheckCounts(file: string): Map<string, number> {
  const { ast } = parseAndCheckFile(file, { warningListener: () => undefined });
  return new Map(
    ast.contract!.functions.map((f) => {
      const counter = new CheckCounter([f]);
      counter.visit(f.body);
      return [f.name, counter.count];
    }),
  );
}

// Every check is analysed, not analysed or unreachable, each listed with its source; field entries are one of the
// three statuses
function expectSoundShape(summary: ContractSummary, file: string): void {
  const oracle = staticCheckCounts(file);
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
