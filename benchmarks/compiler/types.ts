export type ContractSource =
  | { kind: 'file'; filePath: string; normalizePragma?: boolean }
  | { kind: 'inline'; source: string; files?: Record<string, string> };

export interface BenchmarkCase {
  archetype: string;
  name: string;
  source: ContractSource;
}

export interface ContractMetrics {
  archetype: string;
  name: string;
  bytes: number;
  opcount: number;
  stackOps: number;
  introspectionOps: number;
  compileMs: number;
}

export interface VmMetrics {
  name: string;
  opCost: number;
  instructions: number;
  peakStackDepth: number;
}

export interface CashtooBudgetMetrics {
  redeemBytes: number;
  payouts35Budget: number;
  maxUnpaddedPayouts: number;
  payouts178MinPaddingBytes: number;
}

export interface BenchmarkSnapshot {
  schemaVersion: 2;
  timestamp: string;
  gitCommit: string;
  gitBranch: string;
  cashcVersion: string;
  runs: number;
  contracts: ContractMetrics[];
  vmRuns: VmMetrics[];
  cashtooBudget?: CashtooBudgetMetrics;
}
