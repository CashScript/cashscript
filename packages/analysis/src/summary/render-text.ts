// Text rendering of a ContractSummary. It only formats the public object, so text and JSON never disagree. Long
// literals and expressions are shortened here and only here; the JSON keeps them whole.
import type {
  AccountedCheck,
  Check,
  ConstrainedEntry,
  ContractSummary,
  CountSummary,
  FieldEntry,
  FunctionSummary,
  PositionSummary,
  SignatureCheck,
} from './types.js';

export function renderSummaryText(summary: ContractSummary): string {
  const text = [headerText(summary), ...summary.functions.map((f) => renderFunction(summary, f))].join('\n\n') + '\n';
  return text.replace(
    /0x([0-9a-f]{49,})/g,
    (_match, hex: string) => `0x${hex.slice(0, 16)}...${hex.slice(-16)} (${hex.length / 2} bytes)`,
  );
}

function headerText(summary: ContractSummary): string {
  const { provenance: p } = summary;
  const options = p.compilerOptions;
  const enforced = (on: boolean): string => (on ? 'on' : 'OFF');
  return [
    `${summary.contract}    ${summary.file}    (${p.tool} ${p.toolVersion}, cashc ${p.cashcVersion})`,
    `  compiler options: function parameter types enforced ${enforced(options.enforceFunctionParameterTypes)}, ` +
      `locktime guard ${enforced(options.enforceLocktimeGuard)}`,
  ].join('\n');
}

function renderFunction(summary: ContractSummary, f: FunctionSummary): string {
  const params = f.parameters.map((p) => `${p.type} ${p.name}`).join(', ');
  const lines = [
    `${summary.contract}.${f.name}(${params})    ${summary.file}:${f.line}`,
    `  checks           ${accountingText(f)}`,
  ];
  lines.push(f.signatures.length ? '  signatures' : '  signatures       none');
  f.signatures.forEach((s) => lines.push(`    ${signatureText(s)}`));
  lines.push(`  active input     ${activeText(f)}`);
  lines.push(`  inputs           count: ${countText(f.inputCount)}`);
  f.inputs.forEach((p) => lines.push(...positionLines(p)));
  lines.push(`  outputs          count: ${countText(f.outputCount)}`);
  f.outputs.forEach((p) => lines.push(...positionLines(p)));
  for (const { from, to, mayBeSameAs, mayBeSameAsMore, notAnalysedFields } of f.unmentionedOutputs) {
    const head = `[${from === to ? from : `${from}..${to}`}]`.padEnd(14);
    const notes = [
      ...(notAnalysedFields ? [`${notAnalysedFields.join(', ')} NOT ANALYSED (read by a check that was not analysed)`] : []),
      ...(mayBeSameAs ? [`may be the same position as ${labelsText(mayBeSameAs, mayBeSameAsMore)}`] : []),
    ];
    lines.push(`    ${head}no check at a fixed index${notes.length ? `; ${notes.join('; ')}` : ''}`);
  }
  lines.push(`    ${furtherOutputsText(f)}`);
  pushChecks(lines, 'time checks', f.timeChecks);
  pushChecks(lines, 'relations', f.relations);
  pushChecks(lines, 'other checks', f.otherChecks);
  pushLoops(lines, f);
  pushAccounted(lines, 'NOT ANALYSED', f.notAnalysed);
  pushAccounted(lines, 'unreachable', f.unreachable);
  if (f.observations.length) lines.push('  observations', ...f.observations.map((o) => `    [${o.id}] ${o.message}`));
  const names = Object.entries(f.definitions);
  if (names.length) lines.push('  where', ...names.map(([name, value]) => `    ${name} = ${truncate(value)}`));
  return lines.join('\n');
}

function accountingText(f: FunctionSummary): string {
  const a = f.accounting;
  const parts = [`${a.analysed} analysed`, `${a.notAnalysed} not analysed`, `${a.unreachable} unreachable`];
  const incomplete = a.complete ? '' : ' (INCOMPLETE: the analysis lost track of a check, listed as not analysed)';
  const budget = f.budgetExceeded
    ? '\n  ANALYSIS BUDGET EXCEEDED: the summary covers only what was evaluated before the budget ran out'
    : '';
  return `${a.checks} (${parts.join(', ')})${incomplete}; control paths ${f.controlPaths}${budget}`;
}

function signatureText(s: SignatureCheck): string {
  const origin = s.keyOrigin === 'argumentComparedWithConstant' ? `argument, where ${s.keyComparison}` : s.keyOrigin;
  return `${s.kind} with ${s.key} (${origin})${s.message ? ` over ${s.message}` : ''}${conditionText(s.condition)}`;
}

function activeText(f: FunctionSummary): string {
  const a = f.activeInputIndex;
  if (a.kind === 'fixed') return `this.activeInputIndex == ${a.index}`;
  if (a.kind === 'oneOf') return `one of { ${a.indices.join(', ')} }`;
  return 'not fixed';
}

function countText(c: CountSummary): string {
  const parts: string[] = [];
  if (c.exact !== null) parts.push(`== ${c.exact}`);
  else {
    if (c.min !== null) parts.push(`>= ${c.min}`);
    if (c.max !== null) parts.push(`<= ${c.max}`);
  }
  if (!parts.length && !c.otherBounds.length) return 'not constrained';
  const bounds = c.otherBounds.map((b) => `      also: ${truncate(b.expression)}${conditionText(b.condition)}`);
  return [parts.join(', ') || 'no constant bound', ...bounds].join('\n');
}

function positionLines(p: PositionSummary): string[] {
  const head = `[${p.label}]`;
  const lines: string[] = [];
  const pad = (text: string, n: number): string => (text.length >= n ? `${text} ` : text.padEnd(n));
  p.fields.forEach((field, i) => {
    field.entries.forEach((entry, j) => {
      const left = i === 0 && j === 0 ? pad(head, 14) : ' '.repeat(Math.max(14, head.length + 1));
      lines.push(`    ${left}${pad(j === 0 ? field.field : '', 17)}${entryText(entry)}`);
    });
  });
  if (p.read.length) lines.push(`    ${lines.length ? ' '.repeat(14) : pad(head, 14)}read only: ${p.read.join(', ')}`);
  if (p.mayBeSameAs)
    lines.push(`    ${' '.repeat(14)}may be the same position as ${labelsText(p.mayBeSameAs, p.mayBeSameAsMore)}`);
  if (p.index.kind === 'loop') {
    const { variable, offset, from, to, line } = p.index;
    const range = `for every ${variable} from ${from} up to (not including) ${to}`;
    lines.push(
      `    ${' '.repeat(14)}^ index ${p.label}, ${range} (loop at line ${line}${offset ? `, offset ${offset}` : ''})`,
    );
  }
  return lines;
}

function entryText(entry: FieldEntry): string {
  if (entry.status === 'unconstrained') {
    const elsewhere = entry.checkedAt
      ? `; checked at ${labelsText(entry.checkedAt, entry.checkedAtMore)}, which may be the same`
      : '';
    return `unconstrained (no recognised check at this index${elsewhere})`;
  }
  if (entry.status === 'notAnalysed') return `NOT ANALYSED (${entry.reason})`;
  return constrainedText(entry);
}

function constrainedText(entry: ConstrainedEntry): string {
  const value = 'values' in entry ? `{ ${entry.values.join(', ')} }` : entry.value;
  const operator = entry.operator === 'relation' ? 'in relation' : entry.operator;
  const tags = [
    strengthText(entry),
    ...(entry.condition?.length ? [`when ${entry.condition.join(' && ')}`] : []),
    ...(entry.loops ? [`in the loop at line ${entry.loops.join(', ')}`] : []),
  ];
  return `${entry.projection ? `${entry.projection} ` : ''}${operator} ${truncate(value)}   [${tags.join('; ')}]`;
}

function strengthText(entry: ConstrainedEntry): string {
  switch (entry.strength) {
    case 'copiedFromInput':
      return `copied from in[${entry.copiedFrom}]`;
    case 'functionArgument':
      return 'uses a function argument';
    case 'oneOf':
      return 'one of';
    default:
      return entry.strength;
  }
}

function furtherOutputsText(f: FunctionSummary): string {
  const further = f.furtherOutputs;
  if (further.kind === 'none') return 'no further outputs (output count bound)';
  if (further.kind === 'loop') return `outputs from ${further.fromIndex} on: see the loop at line ${further.line}`;
  if (further.kind === 'notAnalysed') {
    const fields = further.fields.join(', ');
    return `outputs from ${further.fromIndex} on: NOT ANALYSED (${fields} read by a check that was not analysed)`;
  }
  const which = further.fromIndex === 0 ? 'any outputs' : `outputs from ${further.fromIndex} on`;
  const same = further.mayBeSameAs
    ? `; may be the same position as ${labelsText(further.mayBeSameAs, further.mayBeSameAsMore)}`
    : '';
  if (further.loopFrom === undefined) return `${which}: unconstrained (no recognised check at a fixed index${same})`;
  const range = `outputs ${further.fromIndex} to ${further.loopFrom - 1}`;
  return `${range}: unconstrained (no recognised check); from ${further.loopFrom} on: see the loop at line ${further.line}`;
}

function pushChecks(lines: string[], title: string, checks: Check[]): void {
  if (!checks.length) return;
  lines.push(`  ${title}`);
  checks.forEach((c) =>
    lines.push(
      `    ${truncate(c.expression)}${c.note ? ` (${c.note})` : ''}${conditionText(c.condition)}${sequenceText(c)}`,
    ),
  );
}

function sequenceText(c: Check): string {
  const lock = c.sequenceLock;
  if (!lock) return '';
  if (lock.kind === 'disabled') return '\n      enforced: nothing (bit 31 of the operand disables the check)';
  if (lock.kind === 'fails') return '\n      enforced: the check always fails';
  if (lock.kind === 'notCovered') return `\n      NOT COVERED: ${lock.reason}`;
  const units = lock.type === 'time' ? `${lock.minimum} units of 512 seconds (${lock.seconds} s)` : `${lock.minimum} blocks`;
  const type = lock.type === 'time' ? 'time' : 'block';
  const sequence = `the active input's sequence number has the disable flag clear, the ${type} type`;
  return `\n      enforced: tx.version >= 2, and ${sequence}, and a relative lock of at least ${units}`;
}

function pushLoops(lines: string[], f: FunctionSummary): void {
  if (!f.loops.length) return;
  lines.push('  loops');
  for (const l of f.loops) {
    const iterations = l.iterations !== undefined ? ` (${l.iterations} iterations)` : '';
    lines.push(`    line ${l.line}: ${l.handling}${iterations}${l.condition ? `, while ${l.condition}` : ''}`);
  }
}

function pushAccounted(lines: string[], title: string, checks: AccountedCheck[]): void {
  if (!checks.length) return;
  lines.push(`  ${title}`);
  for (const { source, reason, occurrences } of checks) {
    const via = source.via
      ? ` via ${source.via.join(' > ')}${occurrences ? ` (and ${occurrences - 1} more call paths)` : ''}`
      : '';
    lines.push(`    ${source.file}:${source.line}  ${truncate(source.text)}${via}   (${reason})`);
  }
}

const conditionText = (condition?: string[]): string => (condition?.length ? `   [when ${condition.join(' && ')}]` : '');

const truncate = (text: string): string => (text.length > 160 ? `${text.slice(0, 157)}...` : text);

const labelsText = (labels: string[], more?: number): string =>
  `${labels.map((l) => `[${l}]`).join(', ')}${more ? ` and ${more} more` : ''}`;
