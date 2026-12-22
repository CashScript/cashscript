import { binToHex } from '@bitauth/libauth';
import {
  asmToScript,
  generateSourceMap,
  generateSourceTags,
  PositionHint,
  scriptToBytecode,
  SingleLocationData,
  SourceTagKind,
} from '@cashscript/utils';
// Imported from source so that these tests count towards its coverage (see vitest.config.ts)
import { formatBitAuthScript } from '../../../utils/src/bitauth-script.js';

describe('formatBitAuthScript()', () => {
  describe('for-loop update derivation', () => {
    it('falls back to deriveSourceText when tagOffset is after an unrelated earlier for loop', () => {
      const sourceCode = ['for (int i = 0; i < 3; i = i + 1) {', '  require(i >= 0);', '}', 'x = x + 2;'].join('\n');

      // Opcode 0 belongs to the earlier loop body; opcode 1 has a FOR_UPDATE tag pointing to line 4 (`x = x + 2`)
      const locationData: SingleLocationData[] = [
        { location: { start: { line: 2, column: 2 }, end: { line: 2, column: 18 } }, positionHint: PositionHint.START },
        { location: { start: { line: 4, column: 0 }, end: { line: 4, column: 9 } }, positionHint: PositionHint.START },
      ];

      const formatted = formatForUpdateTest('OP_NOP OP_1ADD', locationData, sourceCode, 1);

      expect(formatted).toContain('>>> for-loop update (x = x + 2)');
      expect(formatted).not.toContain('>>> for-loop update (i = i + 1)');
    });

    it('parses the full update clause when strings contain ), ;, quotes, escapes, or "for ("', () => {
      const header = 'for (bytes s = "for (;\\")\\\\"; s.length < 3; s = s + \');\\\'\\\\\') {';
      const sourceCode = [header, '  require(s.length > 0);', '}'].join('\n');

      const updateStart = header.indexOf('s = s +');
      const locationData: SingleLocationData[] = [
        { location: { start: { line: 2, column: 2 }, end: { line: 2, column: 24 } }, positionHint: PositionHint.START },
        {
          location: { start: { line: 1, column: updateStart }, end: { line: 1, column: updateStart + 7 } },
          positionHint: PositionHint.START,
        },
      ];

      const formatted = formatForUpdateTest('OP_NOP OP_CAT', locationData, sourceCode, 1);

      expect(formatted).toContain(">>> for-loop update (s = s + ');\\'\\\\')");
    });

    it('ignores ) and ; and "for (" inside block and line comments in the header', () => {
      const sourceCode = [
        'for (',
        '  int i = 0; // for (int fake = 0; fake < 1; fake = fake + 1)',
        '  /* ; ) for ( */ i < 3; // ; )',
        '  i = i + 1 /* ) ; */',
        ') {',
        '  require(i >= 0);',
        '}',
      ].join('\n');

      const locationData: SingleLocationData[] = [
        { location: { start: { line: 6, column: 2 }, end: { line: 6, column: 18 } }, positionHint: PositionHint.START },
        { location: { start: { line: 4, column: 2 }, end: { line: 4, column: 11 } }, positionHint: PositionHint.START },
      ];

      const formatted = formatForUpdateTest('OP_NOP OP_1ADD', locationData, sourceCode, 1);

      expect(formatted).toContain('>>> for-loop update (i = i + 1)');
    });
  });
});

function formatForUpdateTest(
  asm: string,
  locationData: SingleLocationData[],
  sourceCode: string,
  taggedOpcodeIndex: number,
): string {
  const bytecode = binToHex(scriptToBytecode(asmToScript(asm)));
  const sourceMap = generateSourceMap(locationData);
  const sourceTags = generateSourceTags([
    { startIndex: taggedOpcodeIndex, endIndex: taggedOpcodeIndex, kind: SourceTagKind.FOR_UPDATE },
  ]);

  return formatBitAuthScript({ bytecode, sourceMap, sourceTags, logs: [], requires: [] }, sourceCode);
}
