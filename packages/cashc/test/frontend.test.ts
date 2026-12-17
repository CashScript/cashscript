import { fileURLToPath } from 'url';
import { PrimitiveType } from '@cashscript/utils';
import { compileString } from '../src/index.js';
import {
  FunctionDefinitionNode,
  IntLiteralNode,
  RequireNode,
  SourceFileNode,
  TimeOpNode,
  parseAndCheckFile,
  parseAndCheckString,
} from '../src/frontend.js';

const fixture = (name: string): string => fileURLToPath(new URL(`./import-fixtures/${name}`, import.meta.url));

const firstFunction = (ast: SourceFileNode): FunctionDefinitionNode => ast.contract!.functions[0];

describe('Front end (parseAndCheckString / parseAndCheckFile)', () => {
  it('returns the type-checked AST of the contract', () => {
    const { ast } = parseAndCheckString('contract C(int a) { function f(int x) { require(x + a == 3); } }');

    expect(ast).toBeInstanceOf(SourceFileNode);
    expect(parseAndCheckString('contract C() { function f() { require(true); } }').code).toMatch(/^contract C/);
    expect(ast.contract?.name).toEqual('C');
    const statement = firstFunction(ast).body.statements![0] as RequireNode;
    expect(statement).toBeInstanceOf(RequireNode);
    expect(statement.expression.type).toEqual(PrimitiveType.BOOL);
  });

  it('resolves imports from the filesystem and returns their sources', () => {
    const { ast, sources } = parseAndCheckFile(fixture('main.cash'));

    expect(Object.keys(sources)).toEqual(['math.cash']);
    expect(ast.functions.map((func) => func.name)).toEqual(expect.arrayContaining(['addOne', 'double']));
    expect(ast.functions.every((func) => func.sourceFile === 'math.cash')).toBe(true);
  });

  it('resolves imports from the files option when checking a string', () => {
    const files = { 'lib.cash': 'int constant LIMIT = 7;' };
    const { sources } = parseAndCheckString(
      'import "./lib.cash"; contract C() { function f(int x) { require(x < LIMIT); } }',
      {
        files,
      },
    );

    expect(sources).toEqual(files);
  });

  it('keeps the constant a folded literal came from', () => {
    const code =
      'int constant BASE = 10; int constant LIMIT = BASE * 3; contract C() { function f(int x) { require(x < LIMIT); } }';
    const { ast } = parseAndCheckString(code);

    const statement = firstFunction(ast).body.statements![0] as RequireNode;
    const literal = (statement.expression as unknown as { right: IntLiteralNode }).right;
    expect(literal).toBeInstanceOf(IntLiteralNode);
    expect(literal.value).toEqual(30n);
    expect(literal.constant?.name).toEqual('LIMIT');
  });

  it('injects the locktime guard where compilation would, and only then', () => {
    const code = 'contract C() { function f() { require(tx.locktime > 5); } }';

    const guarded = firstFunction(parseAndCheckString(code).ast).body.statements![0];
    expect(guarded).toBeInstanceOf(TimeOpNode);
    expect((guarded as TimeOpNode).isGuard).toBe(true);

    const unguarded = firstFunction(parseAndCheckString(code, { enforceLocktimeGuard: false }).ast).body.statements![0];
    expect(unguarded).toBeInstanceOf(RequireNode);
  });

  it.each([
    ['a type error', 'contract C() { function f(int x) { require(x == 0x01); } }'],
    ['an undefined reference', 'contract C() { function f() { require(y == 1); } }'],
    ['a file without a contract', 'int constant A = 1;'],
    ['a function that does not end in a require', 'contract C() { function f(int x) { int y = x; } }'],
    ['a syntax error', 'contract C() { function f( { } }'],
  ])('throws the same error as compileString for %s', (_name, code) => {
    const compileError = captureError(() => compileString(code));
    const checkError = captureError(() => parseAndCheckString(code));

    expect(checkError).toBeDefined();
    expect(checkError?.constructor).toBe(compileError?.constructor);
    expect(checkError?.message).toEqual(compileError?.message);
  });
});

function captureError(run: () => unknown): Error | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    return error as Error;
  }
}
