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

export interface CashtooVmMetrics {
  name: string;
  redeemBytes: number;
  payouts35OpCost: number;
  payouts35Budget: number;
  payouts35Instructions: number;
  maxUnpaddedPayouts: number;
  payouts178OpCost: number;
  payouts178MinPaddingBytes: number;
}

export interface BenchmarkSnapshot {
  schemaVersion: 1;
  timestamp: string;
  gitCommit: string;
  gitBranch: string;
  cashcVersion: string;
  runs: number;
  contracts: ContractMetrics[];
  vmRuns: CashtooVmMetrics[];
}
