// VM-differential test: the summary's claims against the VM, for every contract in vm-specs.ts.
//
// 1. Semantic search. Starting from each honest transaction (and its variants), random changes produce transactions
//    near it: other amounts, recipients, tokens, commitments, arguments, extra or fewer inputs and outputs. Every
//    transaction the VM accepts is checked against EVERY claim of the summary (evaluate.ts): constrained entries of
//    every kind (with their conditions, in loop rows, through projections and casts, one-of, inequalities,
//    exclusions, implications, relations), count bounds and other count checks, the active input index, relations
//    and other checks, time checks. A false claim on an accepted transaction fails the test.
// 2. Mutation probes. For each unconditional whole-field equality, count bound and fixed active input index, the
//    honest transaction is changed so the claim is false; the VM must reject it, and the failing require must be the
//    one the claim comes from (attribution, through the SDK's debugger). A permissive twin of the contract confirms
//    the change is otherwise valid.
// 3. Coverage, per claim. Every claim of every summary must have held on an accepted transaction with its
//    conditions true (or been confirmed by an attributed probe), and every conditional claim must also have been met
//    on an accepted transaction with its conditions false. A spec whose summary makes no claim at all must be a
//    claim-absence spec (`absent`); a claim that cannot be covered is listed in the spec's `exempt`, with the reason.
//
// SEMANTIC_TRIES (environment variable VM_DIFFERENTIAL_TRIES) sets the number of random transactions per honest one.
import { hexToBin } from '@bitauth/libauth';
import { FunctionSummary, PositionSummary, summarizeFile, summarizeString, SummaryOptions } from '../src/index.js';
import { checkClaims, ClaimResult, listClaims, TxEnv } from './evaluate.js';
import { alice, bob, CAT, evaluate, ft, InputSpec, mallory, nft, OutputSpec, permissiveTwin, TxSpec } from './vm.js';
import { Spec, specs, tokenSource } from './vm-specs.js';

const SEMANTIC_TRIES = Number(process.env.VM_DIFFERENTIAL_TRIES ?? 120);

interface Result {
  accepted: number;
  claims: number;
  violations: string[];
  // claims (by id) held on an accepted transaction with their conditions true, or confirmed by an attributed probe
  held: Set<string>;
  // conditional claims seen on an accepted transaction with their conditions false
  vacuous: Set<string>;
  kinds: Set<string>;
  probes: number;
  attributed: number;
  unattributed: number;
  invalid: number;
  // a sample of the accepted transactions, for the budget scan
  envs: TxEnv[];
}

const totals = { specs: 0, transactions: 0, accepted: 0, claims: 0, probes: 0, attributed: 0, unattributed: 0, invalid: 0 };

describe('VM differential: no claim of the summary is false on a transaction the VM accepts', () => {
  it.each(specs.map((spec) => [spec.name, spec] as const))('%s', async (_name, spec) => {
    const f = summaryOf(spec);
    for (const base of bases(spec))
      expect(await evaluate(base), `honest transaction of ${spec.name}`).toMatchObject({ accepted: true });
    const result: Result = {
      accepted: 0,
      claims: 0,
      violations: [],
      held: new Set(),
      vacuous: new Set(),
      kinds: new Set(),
      probes: 0,
      attributed: 0,
      unattributed: 0,
      invalid: 0,
      envs: [],
    };
    await semanticSearch(spec, f, result);
    await mutationProbes(spec, f, result);
    if (spec.scan) limitScan(spec, f, result);
    expect(result.violations).toEqual([]);
    const claims = listClaims(f);
    if (spec.absent) spec.absent(f);
    else expect(claims.length, `${spec.name} makes no claim: mark it as a claim-absence spec`).toBeGreaterThan(0);
    // coverage per claim: every claim held on an accepted transaction with its conditions true, and every conditional
    // claim also met with its conditions false
    const exempt = (id: string): boolean => (spec.exempt ?? []).some(([pattern]) => id.includes(pattern));
    expect(
      claims.filter((c) => !result.held.has(c.id) && !exempt(c.id)).map((c) => c.id),
      'claims never held',
    ).toEqual([]);
    const never = claims.filter((c) => c.conditional && !result.vacuous.has(c.id) && !exempt(c.id)).map((c) => c.id);
    expect(never, 'conditional claims never seen with their conditions false').toEqual([]);
    accumulate(result);
  });

  it('exercises a meaningful number of claims', () => {
    expect(totals.specs).toEqual(specs.length);
    expect(totals.claims).toBeGreaterThan(10000);
    expect(totals.attributed).toBeGreaterThan(100);
  });
});

function summaryOf(spec: Spec, options: SummaryOptions = {}): FunctionSummary {
  const summary = spec.file ? summarizeFile(spec.file, options) : summarizeString(spec.src!, options);
  return summary.functions.find((f) => f.name === spec.fn)!;
}

const bases = (spec: Spec): TxSpec[] => [spec, ...(spec.variants ?? []).map((v) => ({ ...spec, ...v }))];

function accumulate(result: Result): void {
  totals.specs++;
  totals.accepted += result.accepted;
  totals.claims += result.claims;
  totals.probes += result.probes;
  totals.attributed += result.attributed;
  totals.unattributed += result.unattributed;
  totals.invalid += result.invalid;
}

// ------------------------------------------------------------------ semantic search

async function semanticSearch(spec: Spec, f: FunctionSummary, result: Result): Promise<void> {
  const random = rng(seedOf(spec.name));
  const starts = bases(spec);
  for (let n = 0; n < starts.length * (SEMANTIC_TRIES + 1) && result.violations.length < MAX_VIOLATIONS; n++) {
    const start = starts[n % starts.length];
    const tx = n < starts.length ? cloneTx(start) : mutate(spec, cloneTx(start), random);
    let outcome;
    try {
      outcome = await evaluate(tx);
    } catch {
      continue; // a transaction the SDK cannot build
    }
    totals.transactions++;
    if (!outcome.accepted) continue;
    result.accepted++;
    if (result.envs.length < SCAN_TRANSACTIONS && result.accepted % 3 === 1) result.envs.push(outcome.env);
    for (const claim of checkClaims(f, outcome.env)) record(claim, result, tx);
  }
}

// ------------------------------------------------------------------ budget and limit scan

// The analysis stopped early at every budget from 1 to SCAN_SMALL and at SCAN_SAMPLES budgets spread up to the
// function's full cost, and at every call depth and unroll limit from 0 to SCAN_LIMITS: every claim of every such
// summary is evaluated on the sampled accepted transactions and must hold, the accounting must be complete, and
// `budgetExceeded` must be set exactly when the budget was smaller than the full cost
const SCAN_SMALL = Number(process.env.BUDGET_SCAN_SMALL ?? 40);
const SCAN_SAMPLES = Number(process.env.BUDGET_SCAN_SAMPLES ?? 12);
const SCAN_LIMITS = Number(process.env.LIMIT_SCAN ?? 4);
const SCAN_TRANSACTIONS = 12;
const SCAN_CLOCK = Number(process.env.CLOCK_SCAN ?? 30);

// Date.now returns 0 for the first k - 1 reads and a time past any limit from the k-th: the first read sets the
// deadline, so the guard trips at the (k - 1)-th statement
function withClockRunningOut<T>(k: number, run: () => T): T {
  let reads = 0;
  const spy = vi.spyOn(Date, 'now').mockImplementation(() => (++reads <= k ? 0 : 1e15));
  try {
    return run();
  } finally {
    spy.mockRestore();
  }
}

function limitScan(spec: Spec, f: FunctionSummary, result: Result): void {
  const full = f.analysisWork;
  const budgets = new Set<number>();
  for (let b = 1; b <= Math.min(SCAN_SMALL, full); b++) budgets.add(b);
  for (let k = 1; k <= SCAN_SAMPLES; k++) budgets.add(Math.max(1, Math.round((full * k) / SCAN_SAMPLES)));
  budgets.add(full + 1);
  type Run = { option: SummaryOptions; clockAt?: number; monotone: boolean };
  const runs: Array<[string, Run]> = [...budgets].map((b) => [
    `budget ${b}`,
    { option: { analysisBudget: b }, monotone: true },
  ]);
  // the wall-clock guard, forced at the k-th time the analysis reads the clock
  for (let k = 1; k <= SCAN_CLOCK; k++) runs.push([`clock ${k}`, { option: {}, clockAt: k, monotone: true }]);
  // under the call-depth and unroll limits the claims may take another, equally true form (a loop row for fixed rows,
  // a row relative to the active input): only their truth is checked
  for (let k = 0; k <= SCAN_LIMITS; k++) {
    runs.push([`call depth ${k}`, { option: { maxCallDepth: k }, monotone: false }]);
    runs.push([`unroll ${k}`, { option: { maxUnroll: k }, monotone: false }]);
  }
  // the claims at the full budget, by statement: a lower budget may drop claims or keep them under more conditions,
  // never state anything else ("running out of resources reduces precision, it never manufactures a guarantee")
  const fullClaims = new Map<string, string[][]>();
  for (const c of listClaims(f)) fullClaims.set(c.statement, [...(fullClaims.get(c.statement) ?? []), c.conditions]);
  const unreachable = new Set(f.unreachable.map((u) => `${u.source.line}:${u.source.text}`));
  for (const [label, { option, clockAt, monotone }] of runs) {
    if (result.violations.length >= MAX_VIOLATIONS) return;
    const g = clockAt === undefined ? summaryOf(spec, option) : withClockRunningOut(clockAt, () => summaryOf(spec, option));
    if (clockAt === 1 && (!g.budgetExceeded || listClaims(g).length)) {
      result.violations.push(`${label}: the clock ran out at the first statement, yet the summary makes claims`);
    }
    if (clockAt !== undefined && !g.budgetExceeded && listClaims(g).length !== listClaims(f).length) {
      result.violations.push(`${label}: claims were dropped without budgetExceeded`);
    }
    if (monotone) {
      for (const c of listClaims(g)) {
        const weaker = (fullClaims.get(c.statement) ?? []).some((conditions) =>
          conditions.every((k) => c.conditions.includes(k)),
        );
        if (!weaker) result.violations.push(`${label}: ${c.id} is not a claim of the full analysis`);
      }
      for (const u of g.unreachable) {
        if (!unreachable.has(`${u.source.line}:${u.source.text}`))
          result.violations.push(`${label}: ${u.source.text} unreachable`);
      }
    }
    const a = g.accounting;
    if (!a.complete || a.analysed + a.notAnalysed + a.unreachable !== a.checks)
      result.violations.push(`${label}: accounting ${JSON.stringify(a)}`);
    if (option.analysisBudget !== undefined && g.budgetExceeded !== option.analysisBudget < full) {
      result.violations.push(`${label}: budgetExceeded is ${g.budgetExceeded}, the full cost is ${full}`);
    }
    for (const env of result.envs) {
      for (const claim of checkClaims(g, env)) {
        if (claim.verdict === 'violated')
          result.violations.push(`${label}: ${claim.claim}${claim.why ? ` (${claim.why})` : ''}`);
      }
    }
  }
}

// Enough false claims to show the failure: past it, a spec stops looking (a broken analysis would otherwise make the
// run slow)
const MAX_VIOLATIONS = 20;

function record(claim: ClaimResult, result: Result, tx: TxSpec): void {
  if (claim.verdict === 'violated' && result.violations.length < MAX_VIOLATIONS)
    result.violations.push(`${claim.claim} (${describeTx(tx)}${claim.why ? `; ${claim.why}` : ''})`);
  if (claim.verdict === 'vacuous') result.vacuous.add(claim.id);
  if (claim.verdict !== 'holds') return;
  result.claims++;
  result.held.add(claim.id);
  result.kinds.add(claim.kind);
}

const describeTx = (tx: TxSpec): string =>
  JSON.stringify({ args: tx.args, inputs: tx.inputs.length, outputs: tx.outputs }, (_k, v) =>
    typeof v === 'bigint'
      ? v.toString()
      : v instanceof Uint8Array
        ? `0x${Buffer.from(v).toString('hex')}`
        : v?.template
          ? 'actor'
          : v,
  );

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const seedOf = (name: string): number => [...name].reduce((h, c) => Math.imul(h, 31) + c.charCodeAt(0), 7);

// One to three random changes near the given transaction
function mutate(spec: Spec, tx: TxSpec, random: () => number): TxSpec {
  const pick = <T>(xs: T[]): T => xs[Math.floor(random() * xs.length)];
  const source = spec.src ?? '';
  const numbers = [...new Set([...(source.match(/\b\d+\b/g) ?? []).map(BigInt), 0n, 1n, 2n, 3n, 546n, 1000n, 2000n, 5000n])];
  const hexes = [
    ...new Set([
      ...(source.match(/0x[0-9a-f]*/g) ?? []).map((h) => h.slice(2)),
      '',
      '01',
      '05',
      '0500',
      '0701',
      'aa',
      'ffff',
    ]),
  ].filter((h) => h.length <= 80 && h.length % 2 === 0);
  const owners: OutputSpec['to'][] = [bob, mallory, alice, 'self'];
  const token = (): OutputSpec['token'] =>
    pick([
      undefined,
      nft(pick(hexes)),
      nft(pick(hexes), 'mutable'),
      nft(pick(hexes), 'minting'),
      ft(pick([1n, 3n, 5n, 50n])),
      { ...nft(pick(hexes)), amount: pick([1n, 5n]) },
    ]);
  const changes: Array<() => void> = [
    () => withOutput((o) => (o.amount = pick(numbers.filter((n) => n >= 546n).concat([o.amount + 7n])))),
    () => withOutput((o) => (o.to = pick(owners))),
    () => withOutput((o) => (o.token = token())),
    () => withOutput((o) => o.token?.nft && (o.token.nft.commitment = pick(hexes))),
    () => withOutput((o) => o.token && (o.token.amount = pick([0n, 1n, 3n, 5n, o.token.amount + 1n]))),
    () =>
      tx.outputs.length < 6 &&
      tx.outputs.splice(Math.floor(random() * (tx.outputs.length + 1)), 0, {
        to: pick(owners),
        amount: pick([546n, 1000n, 2000n]),
        token: random() < 0.3 ? token() : undefined,
      }),
    () => tx.outputs.length > 1 && tx.outputs.splice(Math.floor(random() * tx.outputs.length), 1),
    () =>
      tx.inputs.length < 4 &&
      tx.inputs.splice(
        pick([0, tx.inputs.length]),
        0,
        pick([tokenSource, { from: mallory }, { from: bob, token: token() }]),
      ),
    () => removeOtherInput(),
    () => (pick(tx.inputs).sats = pick([100_000n, 5000n, 2000n])),
    () => (pick(tx.inputs).sequence = pick([0, 5, 10, 400, 65535, 4194314, 0xfffffffe, 2 ** 31 + 10])),
    () => (tx.locktime = pick([0, 50, 100, 200, 600_000_000])),
    () => changeArgument(),
  ];
  function withOutput(change: (o: OutputSpec) => unknown): void {
    const o = pick(tx.outputs.filter((x) => !x.opReturn));
    if (o) change(o);
  }
  function removeOtherInput(): void {
    const k = tx.inputs.findIndex((i) => !i.self);
    if (k >= 0) tx.inputs.splice(k, 1);
  }
  function changeArgument(): void {
    const args = [...(tx.args ?? [])];
    const k = Math.floor(random() * args.length);
    if (typeof args[k] === 'bigint') args[k] = pick(numbers.concat([-1n, 4n, 7n]));
    else if (typeof args[k] === 'boolean') args[k] = !args[k];
    else if (args[k] instanceof Uint8Array) {
      const width = (args[k] as Uint8Array).length;
      const options = hexes.filter((h) => h.length === width * 2);
      if (options.length) args[k] = hexToBin(pick(options));
    }
    tx.args = args;
  }
  for (let k = 1 + Math.floor(random() * 3); k > 0; k--) pick(changes)();
  return fund(tx);
}

// Keep the inputs funding the outputs, through an input that is not the contract's
function fund(tx: TxSpec): TxSpec {
  const need = tx.outputs.reduce((sum, o) => sum + o.amount, 0n) + 2000n;
  const have = tx.inputs.reduce((sum, i) => sum + (i.sats ?? 100_000n), 0n);
  if (have >= need) return tx;
  const k = tx.inputs.findIndex((i) => !i.self);
  if (k >= 0) tx.inputs[k] = { ...tx.inputs[k], sats: (tx.inputs[k].sats ?? 100_000n) + need - have };
  else tx.inputs.push({ from: mallory, sats: need - have + 1000n });
  return tx;
}

function cloneTx(tx: TxSpec): TxSpec {
  const token = <T extends { token?: OutputSpec['token'] }>(x: T): T => ({
    ...x,
    token: x.token ? { ...x.token, nft: x.token.nft ? { ...x.token.nft } : undefined } : undefined,
  });
  return { ...tx, args: [...(tx.args ?? [])], inputs: tx.inputs.map(token), outputs: tx.outputs.map(token) };
}

// ------------------------------------------------------------------ mutation probes

type IndexedMutation = [label: string, apply: (tx: TxSpec, n: number) => void];

// The claims probed: equality of a whole field to a value, with no condition and no projection
const PROBED_STRENGTHS = ['constant', 'copiedFromInput', 'expression', 'functionArgument'];

async function mutationProbes(spec: Spec, f: FunctionSummary, result: Result): Promise<void> {
  const twin = permissiveTwin(spec);
  const probe = async (claim: string, id: string, line: number | undefined, change: (tx: TxSpec) => void): Promise<void> => {
    const mutated = cloneTx(spec);
    change(mutated);
    result.probes++;
    let outcome;
    try {
      if (!(await evaluate({ ...mutated, src: twin, file: undefined })).accepted) throw new Error('invalid');
      outcome = await evaluate(mutated, true);
    } catch {
      result.invalid++;
      return;
    }
    if (outcome.accepted) {
      result.violations.push(`${claim}: the VM accepts the change`);
      return;
    }
    // a rejection counts as confirming the claim only when the failing require is the claim's own
    if (line === undefined || outcome.failure?.line === line) {
      result.attributed++;
      result.held.add(id);
    } else result.unattributed++;
  };
  for (const [io, positions] of [
    ['out', f.outputs],
    ['in', f.inputs],
  ] as const) {
    for (const p of positions) {
      for (const field of p.fields) {
        for (const e of field.entries) {
          if (e.status !== 'constrained' || e.operator !== '==' || e.projection || e.condition) continue;
          if (!PROBED_STRENGTHS.includes(e.strength)) continue;
          for (const n of indicesOf(spec, p)) {
            const list = io === 'out' ? spec.outputs : spec.inputs;
            if (n < 0 || n >= list.length) continue;
            const mutations =
              io === 'out' ? outputMutations(field.field, spec.outputs[n]) : inputMutations(field.field, spec.inputs[n]);
            for (const [label, apply] of mutations) {
              const value = 'value' in e ? e.value : '';
              const claim = `${io}[${p.label}].${field.field} == ${value}, changed ${io}[${n}]: ${label}`;
              const id = `${io}[${p.label}].${field.field}  ${e.operator} ${value} []`;
              await probe(claim, id, e.source.line, (tx) => apply(tx, n));
            }
          }
        }
      }
    }
  }
  for (const [claim, id, apply] of countMutations(spec, f)) await probe(claim, id, undefined, apply);
  if (spec.boundaries) await boundaryProbes(spec, f, result);
}

// Count bounds are tight: the honest transaction padded to each bound is accepted (a bound that claimed one more,
// or one fewer, than the script allows would show here or in the probes above)
async function boundaryProbes(spec: Spec, f: FunctionSummary, result: Result): Promise<void> {
  const padded = cloneTx(spec);
  while (f.outputCount.max !== null && padded.outputs.length < f.outputCount.max)
    padded.outputs.push({ to: mallory, amount: 1000n });
  while (f.inputCount.max !== null && padded.inputs.length < f.inputCount.max) padded.inputs.push({ from: mallory });
  const outcome = await evaluate(padded);
  if (!outcome.accepted)
    result.violations.push(`count bounds are not tight: the transaction at the bounds is rejected (${outcome.reason})`);
  else for (const claim of checkClaims(f, outcome.env)) record(claim, result, padded);
}

function indicesOf(spec: Spec, p: PositionSummary): number[] {
  const index = p.index;
  if (index.kind === 'fixed') return [index.index];
  if (index.kind === 'activeRelative') return [spec.inputs.findIndex((i) => i.self) + index.offset];
  // a loop row over the outputs: the counter runs from `from` to the output count, the index is counter + offset
  if (index.kind === 'loop' && /^\d+$/.test(index.from) && index.to === 'tx.outputs.length') {
    const from = Number(index.from);
    return Array.from({ length: Math.max(0, spec.outputs.length - from) }, (_, i) => from + i + index.offset);
  }
  return [];
}

// Changes that make a claimed field differ; token changes keep a token source in the transaction when they create
// a token, so `tokenCategory == 0x` can actually be broken
function outputMutations(field: string, output: OutputSpec): IndexedMutation[] {
  const token = output.token;
  const at = (apply: (x: OutputSpec) => void) => (tx: TxSpec, n: number) => apply(tx.outputs[n]);
  const creating = (apply: (x: OutputSpec) => void) => (tx: TxSpec, n: number) => {
    apply(tx.outputs[n]);
    tx.inputs.push(tokenSource);
  };
  switch (field) {
    case 'value':
      return output.opReturn
        ? []
        : [
            ['value + 7', at((x) => void (x.amount += 7n))],
            ['value 5000', at((x) => void (x.amount = x.amount === 5000n ? 6000n : 5000n))],
          ];
    case 'lockingBytecode':
      return [
        [
          'other recipient',
          at((x) =>
            Object.assign(x, {
              to: x.to === mallory ? bob : mallory,
              opReturn: undefined,
              amount: x.opReturn ? 1000n : x.amount,
            }),
          ),
        ],
      ];
    case 'tokenCategory':
      return token
        ? [
            ['no token', at((x) => void (x.token = undefined))],
            [
              'other capability',
              creating((x) => void (x.token = nft('', token.nft?.capability === 'minting' ? 'mutable' : 'minting'))),
            ],
          ]
        : [
            ['add an NFT', creating((x) => void (x.token = nft('')))],
            ['add fungible tokens', creating((x) => void (x.token = ft(3n)))],
          ];
    case 'tokenAmount':
      return [1n, 3n, 1000n].map((amount): IndexedMutation => [
        `amount ${amount}`,
        creating(
          (x) =>
            void (x.token = {
              ...(x.token ?? { category: CAT }),
              amount: (x.token?.amount ?? 0n) === amount ? amount + 1n : amount,
            }),
        ),
      ]);
    case 'nftCommitment':
      return [
        [
          'commitment + ff',
          creating(
            (x) =>
              void (x.token = {
                ...(x.token ?? { category: CAT, amount: 0n }),
                nft: { capability: x.token?.nft?.capability ?? 'none', commitment: `${x.token?.nft?.commitment ?? ''}ff` },
              }),
          ),
        ],
      ];
    default:
      return [];
  }
}

// Inputs of an actor can be changed freely; the contract's own inputs keep their locking bytecode
function inputMutations(field: string, input: InputSpec): IndexedMutation[] {
  const set = (change: (x: InputSpec) => InputSpec) => (tx: TxSpec, n: number) => void (tx.inputs[n] = change(tx.inputs[n]));
  switch (field) {
    case 'value':
      return [['value + 7', set((x) => ({ ...x, sats: (x.sats ?? 100_000n) + 7n }))]];
    case 'lockingBytecode':
      return input.self ? [] : [['other owner', set((x) => ({ ...x, from: x.from === bob ? mallory : bob }))]];
    case 'tokenCategory':
      return input.token
        ? [
            ['no token', set((x) => ({ ...x, token: undefined }))],
            ['other category', set((x) => ({ ...x, token: { ...x.token!, category: 'bb'.repeat(32) } }))],
          ]
        : [['add an NFT', set((x) => ({ ...x, token: nft('') }))]];
    case 'tokenAmount':
      return [
        [
          'amount + 3',
          set((x) => ({ ...x, token: { ...(x.token ?? { category: CAT }), amount: (x.token?.amount ?? 0n) + 3n } })),
        ],
      ];
    case 'nftCommitment':
      return input.token?.nft
        ? [
            [
              'commitment + ff',
              set((x) => ({
                ...x,
                token: { ...x.token!, nft: { ...x.token!.nft!, commitment: `${x.token!.nft!.commitment}ff` } },
              })),
            ],
          ]
        : [];
    default:
      return [];
  }
}

// Count bounds and a fixed active input index, each broken by one change: [description, claim id, change]
function countMutations(spec: Spec, f: FunctionSummary): Array<[string, string, (tx: TxSpec) => void]> {
  const mutations: Array<[string, string, (tx: TxSpec) => void]> = [];
  const { outputCount: oc, inputCount: ic } = f;
  if (oc.max !== null && spec.outputs.length === oc.max) {
    mutations.push([
      'one more output',
      `outputs count <= ${oc.max}`,
      (tx) => void tx.outputs.push({ to: mallory, amount: 1000n }),
    ]);
  }
  if (oc.min !== null && oc.min > 1 && spec.outputs.length === oc.min) {
    mutations.push(['one fewer output', `outputs count >= ${oc.min}`, (tx) => void tx.outputs.pop()]);
  }
  if (ic.max !== null && spec.inputs.length === ic.max) {
    mutations.push(['one more input', `inputs count <= ${ic.max}`, (tx) => void tx.inputs.push({ from: mallory })]);
  }
  if (ic.min !== null && ic.min > 1 && spec.inputs.length === ic.min) {
    const drop = (tx: TxSpec): void =>
      void tx.inputs.splice(
        tx.inputs.findIndex((i) => !i.self),
        1,
      );
    mutations.push(['one fewer input', `inputs count >= ${ic.min}`, drop]);
  }
  if (f.activeInputIndex.kind === 'fixed') {
    const id = `active input == ${f.activeInputIndex.index}`;
    mutations.push(['contract input shifted', id, (tx) => void tx.inputs.unshift({ from: mallory })]);
  }
  return mutations;
}
