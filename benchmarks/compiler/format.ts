import type { BenchmarkSnapshot, CashtooBudgetMetrics, ContractMetrics, VmMetrics } from './types.js';

function formatInt(value: number): string {
  return value.toLocaleString('en-US');
}

function formatDelta(current: number, base: number, unit = '', lowerIsBetter = true): string {
  const diff = current - base;
  if (diff === 0) {
    return `0${unit} (0.0%)`;
  }
  const sign = diff > 0 ? '+' : '';
  const pct = base === 0 ? 'n/a' : `${sign}${((diff / base) * 100).toFixed(1)}%`;
  const marker = (lowerIsBetter ? diff < 0 : diff > 0) ? '' : ' !';
  return `${sign}${formatInt(diff)}${unit} (${pct})${marker}`;
}

function formatMs(value: number): string {
  return `${value.toFixed(1)} ms`;
}

function formatRunsLabel(runs: number): string {
  return runs === 1 ? '1 run' : `median of ${runs} runs`;
}

type ContractTotals = Omit<ContractMetrics, 'archetype' | 'name'>;

function sumContracts(contracts: ContractMetrics[]): ContractTotals {
  return contracts.reduce(
    (acc, item) => ({
      bytes: acc.bytes + item.bytes,
      opcount: acc.opcount + item.opcount,
      stackOps: acc.stackOps + item.stackOps,
      introspectionOps: acc.introspectionOps + item.introspectionOps,
      compileMs: acc.compileMs + item.compileMs,
    }),
    { bytes: 0, opcount: 0, stackOps: 0, introspectionOps: 0, compileMs: 0 },
  );
}

export function formatSnapshotMarkdown(snapshot: BenchmarkSnapshot): string {
  const lines: string[] = [];
  lines.push(
    `### Compiler Benchmark (${snapshot.cashcVersion} @ \`${snapshot.gitCommit}\`, ${formatRunsLabel(snapshot.runs)})`,
  );
  lines.push('');
  lines.push('| Archetype | Contract | Bytes | Opcodes | Stack Ops | Introspection Ops | Compile |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: |');

  for (const group of groupByArchetype(snapshot.contracts)) {
    lines.push(...group.map((row) => formatContractRow(row.archetype, row.name, row)));
    if (group.length > 1) {
      lines.push(formatContractRow(group[0].archetype, `*Subtotal (${group.length})*`, sumContracts(group)));
    }
  }

  if (snapshot.contracts.length > 1) {
    const label = `**${snapshot.contracts.length} contracts**`;
    lines.push(formatContractRow('**Total**', label, sumContracts(snapshot.contracts)));
  }

  if (snapshot.vmRuns.length > 0) {
    lines.push('', '#### VM Execution (`BCH_2026_05`)', '');
    lines.push('| Benchmark | OpCost | Instructions | Peak Stack Depth |');
    lines.push('| --- | ---: | ---: | ---: |');
    lines.push(...snapshot.vmRuns.map(formatVmRow));
  }

  if (snapshot.cashtooBudget) {
    const { redeemBytes, payouts35Budget, maxUnpaddedPayouts, payouts178MinPaddingBytes } = snapshot.cashtooBudget;
    lines.push('', '#### Cashtoo Ledger.Settle Budget (standard limits)', '');
    lines.push('| Redeem Bytes | 35-Payout Budget | Max Unpadded Payouts | 178-Payout Min Padding |');
    lines.push('| ---: | ---: | ---: | ---: |');
    lines.push(
      `| ${formatInt(redeemBytes)} B | ${formatInt(payouts35Budget)} | ${formatInt(maxUnpaddedPayouts)} | ${formatInt(payouts178MinPaddingBytes)} B |`,
    );
  }

  return lines.join('\n');
}

function groupByArchetype(contracts: ContractMetrics[]): ContractMetrics[][] {
  const archetypes = [...new Set(contracts.map((item) => item.archetype))];
  return archetypes.map((archetype) => contracts.filter((item) => item.archetype === archetype));
}

function formatContractRow(archetype: string, name: string, row: ContractTotals): string {
  return `| ${archetype} | ${name} | ${formatInt(row.bytes)} | ${formatInt(row.opcount)} | ${formatInt(row.stackOps)} | ${formatInt(row.introspectionOps)} | ${formatMs(row.compileMs)} |`;
}

function formatVmRow(vm: VmMetrics): string {
  return `| ${vm.name} | ${formatInt(vm.opCost)} | ${formatInt(vm.instructions)} | ${formatInt(vm.peakStackDepth)} |`;
}

function formatValueWithDelta(current: number, base: number | undefined, unit = '', lowerIsBetter = true): string {
  const delta = base === undefined ? 'new' : formatDelta(current, base, unit, lowerIsBetter);
  return `${formatInt(current)}${unit} (${delta})`;
}

function formatVmComparisonRow(current: VmMetrics, base: VmMetrics | undefined): string {
  return [
    `| ${current.name}`,
    formatValueWithDelta(current.opCost, base?.opCost),
    formatValueWithDelta(current.instructions, base?.instructions),
    `${formatValueWithDelta(current.peakStackDepth, base?.peakStackDepth)} |`,
  ].join(' | ');
}

function formatBudgetComparisonRow(current: CashtooBudgetMetrics, base: CashtooBudgetMetrics | undefined): string {
  return [
    `| ${formatValueWithDelta(current.redeemBytes, base?.redeemBytes, ' B')}`,
    formatValueWithDelta(current.maxUnpaddedPayouts, base?.maxUnpaddedPayouts, '', false),
    `${formatValueWithDelta(current.payouts178MinPaddingBytes, base?.payouts178MinPaddingBytes, ' B')} |`,
  ].join(' | ');
}

function formatContractComparisonRow(archetype: string, name: string, row: ContractTotals, base: ContractTotals): string {
  return `| ${archetype} | ${name} | ${formatInt(row.bytes)} | ${formatDelta(row.bytes, base.bytes, ' B')} | ${formatDelta(row.opcount, base.opcount)} | ${formatDelta(row.stackOps, base.stackOps)} | ${formatDelta(row.introspectionOps, base.introspectionOps)} | ${formatMs(row.compileMs)} |`;
}

export function formatComparisonMarkdown(current: BenchmarkSnapshot, baseline: BenchmarkSnapshot): string {
  const baseByKey = new Map<string, ContractMetrics>(
    baseline.contracts.map((item) => [`${item.archetype}::${item.name}`, item]),
  );

  const lines: string[] = [];
  lines.push(
    `### Compiler Benchmark Diff (\`${baseline.gitCommit}\` -> \`${current.gitCommit}\`, ${formatRunsLabel(current.runs)})`,
  );
  lines.push('');
  lines.push('| Archetype | Contract | Bytes | Bytes Δ | Opcodes Δ | Stack Ops Δ | Introspection Ops Δ | Compile |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');

  const findBase = (row: ContractMetrics): ContractMetrics | undefined => baseByKey.get(`${row.archetype}::${row.name}`);
  const sumBase = (rows: ContractMetrics[]): ContractTotals => sumContracts(rows.map((row) => findBase(row)!));
  const matchedCurrent = current.contracts.filter(findBase);

  for (const group of groupByArchetype(current.contracts)) {
    lines.push(
      ...group.map((row) => {
        const base = findBase(row);
        if (base) return formatContractComparisonRow(row.archetype, row.name, row, base);
        return `| ${row.archetype} | ${row.name} | ${formatInt(row.bytes)} | *(new)* | *(new)* | *(new)* | *(new)* | ${formatMs(row.compileMs)} |`;
      }),
    );

    const matched = group.filter(findBase);
    if (matched.length > 1) {
      const label = `*Matched subtotal (${matched.length})*`;
      lines.push(formatContractComparisonRow(group[0].archetype, label, sumContracts(matched), sumBase(matched)));
    }
  }

  if (matchedCurrent.length > 1) {
    const label = `**${matchedCurrent.length} contracts**`;
    lines.push(
      formatContractComparisonRow('**Matched Total**', label, sumContracts(matchedCurrent), sumBase(matchedCurrent)),
    );
  } else if (matchedCurrent.length === 0) {
    lines.push('');
    lines.push(
      '> Warning: 0 contracts matched the baseline snapshot (check that `--dir`, `--filter`, and `--all-paryon` match).',
    );
  }

  const missing = findMissingNames(current, baseline);
  if (missing.length > 0) {
    lines.push('', `> In the baseline but not in this run: ${missing.join(', ')}`);
  }

  if (current.vmRuns.length > 0) {
    const baseVmByName = new Map<string, VmMetrics>(baseline.vmRuns.map((item) => [item.name, item]));
    lines.push('', '#### VM Execution Diff (`BCH_2026_05`)', '');
    lines.push('| Benchmark | OpCost | Instructions | Peak Stack Depth |');
    lines.push('| --- | ---: | ---: | ---: |');
    lines.push(...current.vmRuns.map((vm) => formatVmComparisonRow(vm, baseVmByName.get(vm.name))));
  }

  if (current.cashtooBudget) {
    lines.push('', '#### Cashtoo Ledger.Settle Budget Diff (standard limits)', '');
    lines.push('| Redeem Bytes | Max Unpadded Payouts | 178-Payout Min Padding |');
    lines.push('| ---: | ---: | ---: |');
    lines.push(formatBudgetComparisonRow(current.cashtooBudget, baseline.cashtooBudget));
  }

  return lines.join('\n');
}

function findMissingNames(current: BenchmarkSnapshot, baseline: BenchmarkSnapshot): string[] {
  const listNames = ({ contracts, vmRuns }: BenchmarkSnapshot): string[] => [
    ...contracts.map((item) => `${item.archetype} ${item.name}`),
    ...vmRuns.map((item) => item.name),
  ];
  const currentNames = new Set(listNames(current));
  return listNames(baseline).filter((name) => !currentNames.has(name));
}
