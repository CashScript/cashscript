import { fileURLToPath } from 'url';
import {
  ConstrainedEntry,
  ContractSummary,
  FieldEntry,
  FunctionSummary,
  PositionSummary,
  summarizeFile,
} from '../src/index.js';

export const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

export function summaryOf(name: string, functionName?: string): FunctionSummary {
  const summary: ContractSummary = summarizeFile(fixture(name));
  const f = functionName ? summary.functions.find((x) => x.name === functionName) : summary.functions[0];
  if (!f) throw new Error(`no function ${functionName} in ${name}`);
  return f;
}

export function output(f: FunctionSummary, label: string): PositionSummary {
  return position(f.outputs, label, 'output');
}

export function input(f: FunctionSummary, label: string): PositionSummary {
  return position(f.inputs, label, 'input');
}

function position(list: PositionSummary[], label: string, side: string): PositionSummary {
  const found = list.find((p) => p.label === label);
  if (!found) throw new Error(`no ${side} ${label}; have ${list.map((p) => p.label).join(', ')}`);
  return found;
}

export function entries(p: PositionSummary, field: string): FieldEntry[] {
  return p.fields.find((x) => x.field === field)?.entries ?? [];
}

export function constrained(p: PositionSummary, field: string): ConstrainedEntry[] {
  return entries(p, field).filter((e): e is ConstrainedEntry => e.status === 'constrained');
}

export const statusOf = (p: PositionSummary, field: string): string[] => entries(p, field).map((e) => e.status);
