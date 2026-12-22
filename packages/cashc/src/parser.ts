import { CharStream, CommonTokenStream } from 'antlr4';
import { Ast } from './ast/AST.js';
import AstBuilder from './ast/AstBuilder.js';
import { ThrowingErrorListener, CashScriptErrorListener, ForwardingErrorListener } from './ast/error-listeners.js';
import { extractVersionConstraints } from './ast/Pragma.js';
import CashScriptLexer from './grammar/CashScriptLexer.js';
import CashScriptParser from './grammar/CashScriptParser.js';

export function parseCode(code: string, errorListener: CashScriptErrorListener = ThrowingErrorListener.INSTANCE): Ast {
  const syntaxErrorListener = new ForwardingErrorListener(errorListener);
  const parser = createParser(code, syntaxErrorListener);
  const parseTree = parser.sourceFile();
  syntaxErrorListener.throwFirstError();

  return new AstBuilder(parseTree).build() as Ast;
}

// Partial parse of leading `pragmaDirective*` rules so version constraints are checked before a full parse.
export function parsePragmas(code: string): string[] {
  const parser = createParser(code);
  const constraints: string[] = [];

  while (parser.getCurrentToken().text === 'pragma') {
    const directive = parser.pragmaDirective();
    if (parser.syntaxErrorsCount > 0) break;
    constraints.push(...extractVersionConstraints(directive));
  }

  return constraints;
}

function createParser(code: string, errorListener?: CashScriptErrorListener): CashScriptParser {
  const lexer = new CashScriptLexer(new CharStream(code));
  lexer.removeErrorListeners();
  if (errorListener) lexer.addErrorListener(errorListener);

  const parser = new CashScriptParser(new CommonTokenStream(lexer));
  parser.removeErrorListeners();
  if (errorListener) parser.addErrorListener(errorListener);

  return parser;
}
