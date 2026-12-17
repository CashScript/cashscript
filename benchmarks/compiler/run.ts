import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compileFile, compileString, version as cashcVersion } from 'cashc';
import { asmToBytecode, asmToScript, countOpcodes, type Artifact } from '@cashscript/utils';
import { benchmarkCashtooLedgerVm } from './cashtoo-vm.js';
import { discoverDirectoryBenchmarks, getDefaultBenchmarks, loadNormalizedImportGraph } from './fixtures.js';
import { formatComparisonMarkdown, formatSnapshotMarkdown } from './format.js';
import type { BenchmarkCase, BenchmarkSnapshot, CashtooVmMetrics, ContractMetrics } from './types.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const STACK_MANAGEMENT_OPS = new Set([
  'OP_PICK',
  'OP_ROLL',
  'OP_DUP',
  'OP_2DUP',
  'OP_3DUP',
  'OP_OVER',
  'OP_2OVER',
  'OP_SWAP',
  'OP_2SWAP',
  'OP_ROT',
  'OP_2ROT',
  'OP_NIP',
  'OP_TUCK',
  'OP_DROP',
  'OP_2DROP',
  'OP_DEPTH',
  'OP_IFDUP',
  'OP_TOALTSTACK',
  'OP_FROMALTSTACK',
]);

const INTROSPECTION_OPS = new Set([
  'OP_INPUTINDEX',
  'OP_ACTIVEBYTECODE',
  'OP_TXVERSION',
  'OP_TXINPUTCOUNT',
  'OP_TXOUTPUTCOUNT',
  'OP_TXLOCKTIME',
  'OP_UTXOVALUE',
  'OP_UTXOBYTECODE',
  'OP_OUTPOINTTXHASH',
  'OP_OUTPOINTINDEX',
  'OP_INPUTBYTECODE',
  'OP_INPUTSEQUENCENUMBER',
  'OP_OUTPUTVALUE',
  'OP_OUTPUTBYTECODE',
  'OP_UTXOTOKENCATEGORY',
  'OP_UTXOTOKENCOMMITMENT',
  'OP_UTXOTOKENAMOUNT',
  'OP_OUTPUTTOKENCATEGORY',
  'OP_OUTPUTTOKENCOMMITMENT',
  'OP_OUTPUTTOKENAMOUNT',
]);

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
  --no-vm              Skip live BCH_2026_05 VM execution benchmarks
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

function countBytecodeMetrics(bytecodeAsm: string): {
  bytes: number;
  opcount: number;
  stackOps: number;
  introspectionOps: number;
} {
  const bytes = asmToBytecode(bytecodeAsm).length;
  // Matches `cashc --opcount` and `Contract.opcount` (excludes data and OP_0..OP_16 pushes).
  const opcount = countOpcodes(asmToScript(bytecodeAsm));

  let stackOps = 0;
  let introspectionOps = 0;
  for (const token of bytecodeAsm.split(/\s+/)) {
    if (STACK_MANAGEMENT_OPS.has(token)) {
      stackOps += 1;
    } else if (INTROSPECTION_OPS.has(token)) {
      introspectionOps += 1;
    }
  }

  return { bytes, opcount, stackOps, introspectionOps };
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

  const { bytes, opcount, stackOps, introspectionOps } = countBytecodeMetrics(artifact.bytecode);

  return {
    artifact,
    metrics: {
      archetype: benchCase.archetype,
      name: benchCase.name,
      bytes,
      opcount,
      stackOps,
      introspectionOps,
      compileMs: Number(median(durations).toFixed(2)),
    },
  };
}

function readBaselineSnapshot(comparePath: string): BenchmarkSnapshot {
  const raw = fs.readFileSync(comparePath, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    (parsed as Partial<BenchmarkSnapshot>).schemaVersion !== 1 ||
    !Array.isArray((parsed as Partial<BenchmarkSnapshot>).contracts) ||
    !Array.isArray((parsed as Partial<BenchmarkSnapshot>).vmRuns)
  ) {
    throw new Error(`Invalid benchmark snapshot in ${comparePath}: expected schemaVersion 1`);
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

  const contracts: ContractMetrics[] = [];
  let cashtooLedgerArtifact: Artifact | undefined;

  for (const benchCase of cases) {
    const { metrics, artifact } = measureContract(benchCase, options.runs);
    contracts.push(metrics);
    if (benchCase.archetype === 'Loops (Cashtoo)' && benchCase.name === 'Ledger') {
      cashtooLedgerArtifact = artifact;
    }
  }

  const vmRuns: CashtooVmMetrics[] = [];
  if (!options.skipVm && cashtooLedgerArtifact) {
    vmRuns.push(benchmarkCashtooLedgerVm(cashtooLedgerArtifact));
  }

  const { gitCommit, gitBranch } = readGitMetadata();
  const snapshot: BenchmarkSnapshot = {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    gitCommit,
    gitBranch,
    cashcVersion,
    runs: options.runs,
    contracts,
    vmRuns,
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
