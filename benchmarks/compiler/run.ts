import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compileFile, compileString, version as cashcVersion } from 'cashc';
import type { Artifact } from '@cashscript/utils';
import { benchmarkCashtooLedgerVm } from './cashtoo-vm.js';
import { discoverDirectoryBenchmarks, getDefaultBenchmarks, loadNormalizedImportGraph } from './fixtures.js';
import { formatComparisonMarkdown, formatSnapshotMarkdown } from './format.js';
import { countBytecodeMetrics } from './metrics.js';
import type { BenchmarkCase, BenchmarkSnapshot, ContractMetrics } from './types.js';
import { createBenchmarkVm } from './vm.js';
import { benchmarkMillerVm, benchmarkVkxVm } from './zk-vm.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

interface CliOptions {
  jsonPath?: string;
  comparePath?: string;
  dirPath?: string;
  normalizePragma: boolean;
  filter?: string;
  allParyon: boolean;
  runs: number;
  skipVm: boolean;
  help: boolean;
}

type PreparedCompileFn = () => Artifact;

function printUsage(): void {
  console.log(`Usage: pnpm bench:compiler [options]

Options:
  --json <path>        Write benchmark snapshot JSON to <path>
  --compare <path>     Compare current run against a baseline JSON snapshot
  --dir <path>         Benchmark all .cash contracts found under <path>
  --normalize-pragma   Rewrite pragma directives to >=0.14.0 across imports (requires --dir)
  --filter <substr>    Run only contracts matching <substr> (case-insensitive)
  --all-paryon         Include all 27 contracts from @paryonusd/contracts
  --runs <n>           Number of timed compile runs per contract (default: 3)
  --no-vm              Skip the BCH_2026_05 VM execution benchmarks
  -h, --help           Show this help message`);
}

function parseCliArgs(argv: string[]): CliOptions {
  const { values, positionals } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    options: {
      json: { type: 'string' },
      compare: { type: 'string' },
      dir: { type: 'string' },
      'normalize-pragma': { type: 'boolean', default: false },
      filter: { type: 'string' },
      'all-paryon': { type: 'boolean', default: false },
      runs: { type: 'string', default: '3' },
      'no-vm': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    return {
      normalizePragma: false,
      allParyon: false,
      runs: 3,
      skipVm: false,
      help: true,
    };
  }

  if (positionals.length > 0) {
    throw new Error(`Unexpected positional argument(s): ${positionals.join(', ')}`);
  }

  const runsRaw = values.runs;
  if (!/^\d+$/.test(runsRaw) || Number.parseInt(runsRaw, 10) < 1) {
    throw new Error(`Invalid --runs value "${runsRaw}": expected a positive integer`);
  }

  if (values['normalize-pragma'] && !values.dir) {
    throw new Error('--normalize-pragma requires --dir <path>');
  }

  if (values['all-paryon'] && values.dir) {
    throw new Error('--all-paryon cannot be combined with --dir <path>');
  }

  return {
    jsonPath: values.json,
    comparePath: values.compare,
    dirPath: values.dir,
    normalizePragma: values['normalize-pragma'],
    filter: values.filter,
    allParyon: values['all-paryon'],
    runs: Number.parseInt(runsRaw, 10),
    skipVm: values['no-vm'],
    help: values.help,
  };
}

function readGitMetadata(): { gitCommit: string; gitBranch: string } {
  const execOpts: ExecFileSyncOptionsWithStringEncoding = {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'ignore'],
  };
  try {
    const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], execOpts).trim();
    const gitBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], execOpts).trim();
    const isDirty = execFileSync('git', ['status', '--porcelain'], execOpts).trim().length > 0;
    return { gitCommit: isDirty ? `${commit}-dirty` : commit, gitBranch };
  } catch {
    return { gitCommit: 'unknown', gitBranch: 'unknown' };
  }
}

function prepareCompile(benchCase: BenchmarkCase): PreparedCompileFn {
  const silentOptions = { warningListener: (): void => {} };

  if (benchCase.source.kind === 'inline') {
    const { source, files } = benchCase.source;
    return () => compileString(source, files ? { ...silentOptions, files } : silentOptions);
  }

  if (benchCase.source.normalizePragma) {
    // Hoist disk reads and pragma normalisation across the import graph outside the timed loop.
    const { source, files } = loadNormalizedImportGraph(benchCase.source.filePath);
    return () => compileString(source, { ...silentOptions, files });
  }

  const { filePath } = benchCase.source;
  return () => compileFile(filePath, silentOptions);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[middle];
  }
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

function measureContract(benchCase: BenchmarkCase, runs: number): { metrics: ContractMetrics; artifact: Artifact } {
  const compileOnce = prepareCompile(benchCase);
  // Warmup compile so JIT and ANTLR parser tables are initialised before timing.
  let artifact = compileOnce();
  const durations: number[] = [];

  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    artifact = compileOnce();
    durations.push(performance.now() - start);
  }

  return {
    artifact,
    metrics: {
      archetype: benchCase.archetype,
      name: benchCase.name,
      ...countBytecodeMetrics(artifact.bytecode),
      compileMs: Number(median(durations).toFixed(2)),
    },
  };
}

function runVmBenchmarks(
  findArtifact: (archetype: string, name: string) => Artifact | undefined,
): Pick<BenchmarkSnapshot, 'vmRuns' | 'cashtooBudget'> {
  const vm = createBenchmarkVm();
  const ledger = findArtifact('Loops (Cashtoo)', 'Ledger');
  const vkx = findArtifact('ZK (BN254)', 'vkx');
  const miller = findArtifact('ZK (BN254)', 'miller');

  const cashtoo = ledger && benchmarkCashtooLedgerVm(vm, ledger);
  return {
    vmRuns: [
      ...(cashtoo?.vmRuns ?? []),
      ...(vkx ? [benchmarkVkxVm(vm, vkx)] : []),
      ...(miller ? [benchmarkMillerVm(vm, miller)] : []),
    ],
    cashtooBudget: cashtoo?.budget,
  };
}

function readBaselineSnapshot(comparePath: string): BenchmarkSnapshot {
  const raw = fs.readFileSync(comparePath, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    (parsed as Partial<BenchmarkSnapshot>).schemaVersion !== 2 ||
    !Array.isArray((parsed as Partial<BenchmarkSnapshot>).contracts) ||
    !Array.isArray((parsed as Partial<BenchmarkSnapshot>).vmRuns)
  ) {
    throw new Error(`Invalid benchmark snapshot in ${comparePath}: expected schemaVersion 2 (create a new one with --json)`);
  }
  return parsed as BenchmarkSnapshot;
}

function main(): void {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }

  // Read and validate baseline up front so typos fail fast and --json cannot overwrite --compare.
  const baseline = options.comparePath ? readBaselineSnapshot(options.comparePath) : undefined;

  let cases = options.dirPath
    ? discoverDirectoryBenchmarks(options.dirPath, options.normalizePragma)
    : getDefaultBenchmarks({ allParyon: options.allParyon });

  if (options.filter) {
    const needle = options.filter.toLowerCase();
    cases = cases.filter(
      (item) => item.name.toLowerCase().includes(needle) || item.archetype.toLowerCase().includes(needle),
    );
  }

  if (cases.length === 0) {
    throw new Error('No benchmark contracts matched the selection.');
  }

  const results = cases.map((benchCase) => ({ benchCase, ...measureContract(benchCase, options.runs) }));

  // The VM benchmarks use the arguments of specific contracts, so they only run on the built-in fixtures
  const findArtifact = (archetype: string, name: string): Artifact | undefined =>
    results.find(({ benchCase }) => benchCase.archetype === archetype && benchCase.name === name)?.artifact;
  const vmResults = options.skipVm || options.dirPath ? { vmRuns: [] } : runVmBenchmarks(findArtifact);

  const { gitCommit, gitBranch } = readGitMetadata();
  const snapshot: BenchmarkSnapshot = {
    schemaVersion: 2,
    timestamp: new Date().toISOString(),
    gitCommit,
    gitBranch,
    cashcVersion,
    runs: options.runs,
    contracts: results.map(({ metrics }) => metrics),
    ...vmResults,
  };

  if (options.jsonPath) {
    const resolvedOut = path.resolve(options.jsonPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, `${JSON.stringify(snapshot, null, 2)}\n`);
  }

  if (baseline) {
    console.log(formatComparisonMarkdown(snapshot, baseline));
  } else {
    console.log(formatSnapshotMarkdown(snapshot));
  }
}

try {
  main();
} catch (error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Benchmark failed: ${message}`);
  process.exitCode = 1;
}
