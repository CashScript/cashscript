import { runCli } from '../src/index.js';
import { fixture } from './helpers.js';

function run(args: string[]): { code: number; out: string; err: string } {
  let out = '';
  let err = '';
  const code = runCli(args, { out: (text) => void (out += text), err: (text) => void (err += text) });
  return { code, out, err };
}

describe('cashcheck command line', () => {
  it('prints a text summary and exits 0, observations included', () => {
    const result = run(['summary', fixture('observations/escrow-shared.cash')]);
    expect(result.code).toEqual(0);
    expect(result.out).toMatch(/^EscrowShared {4}escrow-shared\.cash {4}\(@cashscript\/analysis [\d.]+, cashc [\d.]+\)/);
    expect(result.out).toMatch(/^EscrowShared\.spend\(pubkey pk, sig s\)/m);
    expect(result.out).toMatch(/\[output-shared-by-inputs\]/);
  });

  it('prints JSON for one function, with its provenance', () => {
    const result = run(['summary', fixture('shapes/multi.cash'), '--function', 'inherit', '--json']);
    expect(result.code).toEqual(0);
    const json = JSON.parse(result.out);
    expect(Object.keys(json)).toEqual([
      'schemaVersion',
      'provenance',
      'contract',
      'file',
      'constructorParameters',
      'functions',
    ]);
    expect(json.schemaVersion).toEqual(2);
    expect(json.provenance).toMatchObject({
      tool: '@cashscript/analysis',
      compilerOptions: { enforceFunctionParameterTypes: true, enforceLocktimeGuard: true },
      sources: [{ file: 'multi.cash', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }],
    });
    expect(json.functions.map((f: { name: string }) => f.name)).toEqual(['inherit']);
    expect(Object.keys(json.functions[0])).toContain('accounting');
  });

  it('passes the compiler options on and records them', () => {
    const result = run(['summary', fixture('shapes/multi.cash'), '-S', '-L', '--json']);
    const json = JSON.parse(result.out);
    expect(json.provenance.compilerOptions).toEqual({ enforceFunctionParameterTypes: false, enforceLocktimeGuard: false });
    const text = run(['summary', fixture('shapes/multi.cash'), '--skip-enforce-locktime-guard']).out;
    expect(text).toMatch(/function parameter types enforced on, locktime guard OFF/);
  });

  it('exits 1 for a missing file, an unknown function and usage errors', () => {
    expect(run(['summary', 'no-such-file.cash'])).toMatchObject({ code: 1, err: 'No such file: no-such-file.cash\n' });
    const unknown = run(['summary', fixture('shapes/multi.cash'), '--function', 'nope']);
    expect(unknown).toMatchObject({ code: 1, err: "Function 'nope' not found in contract Multi\n" });
    expect(run(['summary']).code).toEqual(1);
    expect(run(['lint']).code).toEqual(1);
  });

  it('exits 1 with the compiler error, without an internal-error prefix, when the contract does not compile', () => {
    const result = run(['summary', fixture('invalid/does-not-compile.cash')]);
    expect(result.code).toEqual(1);
    expect(result.err).toMatch(/^Type 'bytes1' can not be assigned to variable of type 'int' at Line 4/);
    expect(result.err).not.toMatch(/Internal error/);
  });
  it('rejects a budget that is not a positive integer, and says when the budget ran out', () => {
    for (const budget of ['abc', '0', '-5', '1.5', '2000000']) {
      expect(run(['summary', fixture('shapes/multi.cash'), '--budget', budget]).code).toEqual(1);
    }
    // text that is not a whole number is rejected by the flag, even where Number() would read it as one
    for (const flag of ['--max-call-depth', '--max-unroll', '--time-limit']) {
      for (const value of ['x', '1e1', '0x10', '']) {
        expect(run(['summary', fixture('shapes/multi.cash'), flag, value]).err).toMatch(/a whole number/);
      }
    }
    expect(run(['summary', fixture('shapes/multi.cash'), '--max-unroll', '5000']).code).toEqual(1);
    const limited = JSON.parse(
      run(['summary', fixture('shapes/multi.cash'), '--json', '--max-call-depth', '2', '--max-unroll', '3']).out,
    );
    expect(limited.provenance).toMatchObject({ maxCallDepth: 2, maxUnroll: 3 });
    const low = run(['summary', fixture('shapes/helpers.cash'), '--budget', '2']);
    expect(low.code).toEqual(0);
    expect(low.out).toMatch(/ANALYSIS BUDGET EXCEEDED/);
  });

  it('passes --time-limit to the analysis', () => {
    // the clock reads 0 when the analysis starts and 2 seconds on every later read
    let reads = 0;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => (reads++ === 0 ? 0 : 2000));
    try {
      expect(run(['summary', fixture('shapes/helpers.cash'), '--time-limit', '1000']).out).toMatch(
        /ANALYSIS BUDGET EXCEEDED/,
      );
      reads = 0;
      expect(run(['summary', fixture('shapes/helpers.cash')]).out).not.toMatch(/ANALYSIS BUDGET EXCEEDED/);
    } finally {
      spy.mockRestore();
    }
  });
});
