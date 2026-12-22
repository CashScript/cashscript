import { URL } from 'url';
import { parseCode, parsePragmas } from '../../src/parser.js';
import { compileString } from '../../src/index.js';
import type { CashScriptErrorListener } from '../../src/index.js';
import { ParseError, VersionError } from '../../src/Errors.js';
import { readCashFiles } from '../test-utils.js';

const VALID_CONTRACT_FILES = new URL('../valid-contract-files', import.meta.url);

describe('Pragma pre-parse checking', () => {
  describe('parsePragmas', () => {
    it('extracts single, range, exact, and multiple leading pragmas', () => {
      expect(parsePragmas('pragma cashscript >=0.15.0;\ncontract C() {}')).toEqual(['>=0.15.0']);
      expect(parsePragmas('pragma cashscript 0.15.0;\ncontract C() {}')).toEqual(['=0.15.0']);
      expect(parsePragmas('pragma cashscript >=0.15.0 <1.0.0;\ncontract C() {}')).toEqual(['>=0.15.0', '<1.0.0']);
      expect(parsePragmas('pragma cashscript>=0.15.0<1.0.0;\ncontract C() {}')).toEqual(['>=0.15.0', '<1.0.0']);
      expect(parsePragmas('pragma cashscript >=0.8.0;\npragma cashscript <1.0.0;\ncontract C() {}')).toEqual([
        '>=0.8.0',
        '<1.0.0',
      ]);
    });

    it('skips leading and inline comments and ignores pragmas inside comments', () => {
      const code = `
        // pragma cashscript >=999.0.0;
        /*
         * pragma cashscript >=888.0.0;
         */
        pragma /* inline */ cashscript /* op */ >= /* ver */ 0.15.0 /* end */ ;
        contract C() {}
      `;
      expect(parsePragmas(code)).toEqual(['>=0.15.0']);
    });

    it('stops at malformed pragmas while preserving earlier valid pragmas', () => {
      expect(parsePragmas('pragma cashscript >1;\ncontract C() {}')).toEqual([]);
      expect(parsePragmas('pragma cashscript >=0.15.0\ncontract C() {}')).toEqual([]);
      expect(parsePragmas('pragma cashscript >=0.15.0 <0.16.0 <0.17.0;')).toEqual([]);
      expect(parsePragmas('pragma cashscript ==0.15.0;')).toEqual([]);
      expect(parsePragmas('pragma cashscript0.15.0;')).toEqual([]);
      expect(parsePragmas('pragma cashscript >=999.0.0;\npragma future feature;\n')).toEqual(['>=999.0.0']);
    });

    it('matches parseCode(code).pragmas for all valid contract files', () => {
      readCashFiles(VALID_CONTRACT_FILES).forEach((file) => {
        expect(parsePragmas(file.contents)).toEqual(parseCode(file.contents).pragmas);
      });
    });
  });

  describe('compileString version checks before parsing', () => {
    it('throws VersionError instead of ParseError when a contract uses newer grammar syntax', () => {
      const code = `
        pragma cashscript >=999.0.0;
        import { foo } from "./lib.cash";
        struct Point { int x; int y; }
        contract Future() {
          function spend() { require(true); }
        }
      `;

      expect(() => compileString(code)).toThrow(VersionError);
      expect(() => compileString(code)).toThrow(/does not satisfy version constraint >=999\.0\.0/);
    });

    it('throws VersionError instead of ParseError when a contract uses unfamiliar lexer tokens', () => {
      const code = `
        pragma cashscript >=999.0.0;
        @decorator
        contract Future() {
          function spend(bool flag) {
            int x = flag ? 1 : 2;
            require(x == 1);
          }
        }
      `;

      expect(() => compileString(code)).toThrow(VersionError);
    });

    it('throws VersionError instead of ParseError when a contract targets an older version with removed syntax', () => {
      const code = `
        pragma cashscript ^0.10.0;
        contract Legacy() {
          function spend(bytes b) {
            require(bytes20(b) == 0x00);
          }
        }
      `;

      expect(() => compileString(code)).toThrow(VersionError);
      expect(() => compileString(code)).toThrow(/does not satisfy version constraint \^0\.10\.0/);
    });

    it('throws VersionError when a later pragma in a multi-pragma header fails before newer syntax', () => {
      const code = `
        pragma cashscript >=0.8.0;
        pragma cashscript >=999.0.0;
        struct Future { int x; }
      `;

      expect(() => compileString(code)).toThrow(VersionError);
    });

    it('does not invoke a custom errorListener when the version pragma fails', () => {
      const syntaxError = vi.fn();
      const errorListener: CashScriptErrorListener = { syntaxError };
      const code = `
        pragma cashscript >=999.0.0;
        @future
        contract C() { function f() { int x = true ? 1 : 2; } }
      `;

      expect(() => compileString(code, { errorListener })).toThrow(VersionError);
      expect(syntaxError).not.toHaveBeenCalled();
    });

    it('still throws ParseError and invokes errorListener for a malformed pragma', () => {
      const syntaxError = vi.fn();
      const errorListener: CashScriptErrorListener = { syntaxError };
      const code = 'pragma cashscript >1;\ncontract C() { function f() { require(true); } }';

      expect(() => compileString(code, { errorListener })).toThrow(ParseError);
      expect(syntaxError).toHaveBeenCalled();
    });

    it('ignores pragma text inside string literals and rejects misplaced pragmas with ParseError', () => {
      const withStringLiteral = `
        contract C() {
          function spend() {
            string s = "pragma cashscript >=999.0.0;";
            require(s.length > 0);
          }
        }
      `;
      expect(() => compileString(withStringLiteral)).not.toThrow();

      const misplacedPragma = `
        import "./lib.cash";
        pragma cashscript >=999.0.0;
        contract C() { function spend() { require(true); } }
      `;
      expect(() => compileString(misplacedPragma)).toThrow(ParseError);
    });
  });
});
