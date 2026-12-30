import { compileString, type CashScriptWarning } from '../src/index.js';
import { parseCode } from '../src/parser.js';
import SymbolTableTraversal from '../src/semantic/SymbolTableTraversal.js';
import UncheckedPathWarningsTraversal from '../src/semantic/UncheckedPathWarningsTraversal.js';

const warningsOf = (body: string): string[] => {
  const warnings: string[] = [];
  compileString(
    `function check(int a) { require(a == 1); }
    contract Test() { function spend(int a) { ${body} } }`,
    { warningListener: (warning: CashScriptWarning) => warnings.push(warning.message) },
  );
  return warnings.filter((message) => message.includes('without passing any require'));
};

describe('warning about paths without a check', () => {
  it.each([
    ['an if without else', 'if (a == 1) { require(a == 2); }'],
    [
      'one branch without a check on every path',
      'if (a == 1) { if (a == 2) { require(a == 3); } } else { require(a == 4); }',
    ],
    ['a while loop', 'while (a < 3) { a = a + 1; require(a < 9); }'],
    ['a for loop', 'for (int i = 0; i < a; i++) { require(i < 9); }'],
    ['a for loop that never runs', 'for (int i = 3; i < 3; i++) { require(a < 9); }'],
  ])('warns about %s', (_, body) => {
    expect(warningsOf(body)).toEqual([expect.stringContaining("Function 'spend' may be spendable")]);
  });

  it.each([
    ['a check at the start', 'require(a > 0); if (a == 1) { require(a == 2); }'],
    ['a check in both branches', 'if (a == 1) { require(a == 2); } else { require(a == 3); }'],
    ['a do-while loop', 'do { a = a + 1; require(a < 9); } while (a < 3);'],
    ['a for loop that always runs', 'for (int i = 0; i < 3; i++) { require(a > i); }'],
    ['a time check', 'require(tx.time >= 100); if (a == 1) { require(a == 2); }'],
    ['a function that checks', 'check(a); if (a == 1) { require(a == 2); }'],
  ])('does not warn with %s', (_, body) => {
    expect(warningsOf(body)).toEqual([]);
  });

  it('analyses every function once', () => {
    const functions = Array.from(
      { length: 60 },
      (_, i) => `function f${i + 1}(int a) { f${i}(a); f${i}(a); require(a > ${i}); }`,
    );
    const source = `function f0(int a) { require(a > 0); } ${functions.join(' ')}
      contract Test() { function spend(int a) { f60(a); } }`;
    const ast = parseCode(source).accept(new SymbolTableTraversal());
    const listener = vi.fn();
    ast.accept(new UncheckedPathWarningsTraversal(listener));
    expect(listener).not.toHaveBeenCalled();
  });
});
