import type { BenchmarkSnapshot, CashtooVmMetrics, ContractMetrics } from './types.js';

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

function sumContracts(contracts: ContractMetrics[]): {
  bytes: number;
  opcount: number;
  stackOps: number;
  introspectionOps: number;
  compileMs: number;
} {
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

  for (const row of snapshot.contracts) {
    lines.push(
      `| ${row.archetype} | ${row.name} | ${formatInt(row.bytes)} | ${formatInt(row.opcount)} | ${formatInt(row.stackOps)} | ${formatInt(row.introspectionOps)} | ${formatMs(row.compileMs)} |`,
    );
  }

  if (snapshot.contracts.length > 1) {
    const totals = sumContracts(snapshot.contracts);
    lines.push(
      `| **Total** | **${snapshot.contracts.length} contracts** | **${formatInt(totals.bytes)}** | **${formatInt(totals.opcount)}** | **${formatInt(totals.stackOps)}** | **${formatInt(totals.introspectionOps)}** | **${formatMs(totals.compileMs)}** |`,
    );
  }

  if (snapshot.vmRuns.length > 0) {
    lines.push('');
    lines.push('#### Live VM Execution (`BCH_2026_05` standard limits)');
    lines.push('');
    lines.push(
      '| Benchmark | Redeem Bytes | 35-Payout OpCost | 35-Payout Instructions | Max Unpadded Payouts | 178-Payout OpCost | 178-Payout Min Padding |',
    );
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const vm of snapshot.vmRuns) {
      lines.push(
        `| ${vm.name} | ${formatInt(vm.redeemBytes)} B | ${formatInt(vm.payouts35OpCost)} / ${formatInt(vm.payouts35Budget)} | ${formatInt(vm.payouts35Instructions)} | ${formatInt(vm.maxUnpaddedPayouts)} | ${formatInt(vm.payouts178OpCost)} | ${formatInt(vm.payouts178MinPaddingBytes)} B |`,
      );
    }
  }

  return lines.join('\n');
}

function formatVmComparisonRow(current: CashtooVmMetrics, base: CashtooVmMetrics | undefined): string {
  if (!base) {
    return `| ${current.name} | ${formatInt(current.redeemBytes)} B (new) | ${formatInt(current.payouts35OpCost)} (new) | ${formatInt(current.maxUnpaddedPayouts)} (new) | ${formatInt(current.payouts178OpCost)} (new) | ${formatInt(current.payouts178MinPaddingBytes)} B (new) |`;
  }
  return [
    `| ${current.name}`,
    `${formatInt(current.redeemBytes)} B (${formatDelta(current.redeemBytes, base.redeemBytes, ' B')})`,
    `${formatInt(current.payouts35OpCost)} (${formatDelta(current.payouts35OpCost, base.payouts35OpCost)})`,
    `${formatInt(current.maxUnpaddedPayouts)} (${formatDelta(current.maxUnpaddedPayouts, base.maxUnpaddedPayouts, '', false)})`,
    `${formatInt(current.payouts178OpCost)} (${formatDelta(current.payouts178OpCost, base.payouts178OpCost)})`,
    `${formatInt(current.payouts178MinPaddingBytes)} B (${formatDelta(current.payouts178MinPaddingBytes, base.payouts178MinPaddingBytes, ' B')}) |`,
  ].join(' | ');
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

  const matchedCurrent: ContractMetrics[] = [];
  const matchedBase: ContractMetrics[] = [];

  for (const row of current.contracts) {
    const base = baseByKey.get(`${row.archetype}::${row.name}`);
    if (!base) {
      lines.push(
        `| ${row.archetype} | ${row.name} | ${formatInt(row.bytes)} | *(new)* | *(new)* | *(new)* | *(new)* | ${formatMs(row.compileMs)} |`,
      );
      continue;
    }
    matchedCurrent.push(row);
    matchedBase.push(base);
    lines.push(
      `| ${row.archetype} | ${row.name} | ${formatInt(row.bytes)} | ${formatDelta(row.bytes, base.bytes, ' B')} | ${formatDelta(row.opcount, base.opcount)} | ${formatDelta(row.stackOps, base.stackOps)} | ${formatDelta(row.introspectionOps, base.introspectionOps)} | ${formatMs(row.compileMs)} |`,
    );
  }

  if (matchedCurrent.length > 1) {
    const curTotals = sumContracts(matchedCurrent);
    const baseTotals = sumContracts(matchedBase);
    lines.push(
      `| **Matched Total** | **${matchedCurrent.length} contracts** | **${formatInt(curTotals.bytes)}** | **${formatDelta(curTotals.bytes, baseTotals.bytes, ' B')}** | **${formatDelta(curTotals.opcount, baseTotals.opcount)}** | **${formatDelta(curTotals.stackOps, baseTotals.stackOps)}** | **${formatDelta(curTotals.introspectionOps, baseTotals.introspectionOps)}** | **${formatMs(curTotals.compileMs)}** |`,
    );
  } else if (matchedCurrent.length === 0) {
    lines.push('');
    lines.push(
      '> Warning: 0 contracts matched the baseline snapshot (check that `--dir`, `--filter`, and `--all-paryon` match).',
    );
  }

  if (current.vmRuns.length > 0) {
    const baseVmByName = new Map<string, CashtooVmMetrics>(baseline.vmRuns.map((item) => [item.name, item]));
    lines.push('');
    lines.push('#### Live VM Diff (`BCH_2026_05` standard limits)');
    lines.push('');
    lines.push(
      '| Benchmark | Redeem Bytes | 35-Payout OpCost | Max Unpadded Payouts | 178-Payout OpCost | 178-Payout Min Padding |',
    );
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
    for (const vm of current.vmRuns) {
      lines.push(formatVmComparisonRow(vm, baseVmByName.get(vm.name)));
    }
  }

  return lines.join('\n');
}
