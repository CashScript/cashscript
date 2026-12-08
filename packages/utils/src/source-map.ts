import { FullLocationData, PositionHint, SingleLocationData, SourceTagEntry, SourceTagKind } from './types.js';
import { DebugFrame, InlineRange } from './artifact.js';

/*
 * The source mappings for the bytecode use the following notation (similar to Solidity):
 *
 * `sl:sc:el:ec:h`
 *
 * Where `sl` is the start line, `sc` - start column, `el` - end line, and `ec` - end column
 * of the range in the source file.
 * `h` is the position hint denoting where to place the instruction - at the beginning of the parent AST block
 * or at the end.
 * `h` is used with AST blocks, instructions of which surround children blocks, like function declarations and
 * if-then-else blocks.
 *
 * Mappings are a list of `sl:sc:el:ec:h` separated by `;`. Each of these elements corresponds to an instruction.
 *
 * In order to compress these source mappings, the following rules are used:
 *
 * If a field is empty, the value of the preceding element is used.
 * If a `:` is missing, all the following fields are considered empty.
 * This means the following source mappings represent the same information:
 *
 * 14:20:14:29;14:20:14:29;14:12:14:30;14:34:14:43;14:34:14:43
 *
 * 14:20:14:29;;:12::30;:34::43;
 *
 */
export function generateSourceMap(locationData: FullLocationData): string {
  let prevStartLine = 0;
  let prevStartColumn = 0;
  let prevEndLine = 0;
  let prevEndColumn = 0;
  let prevHint = PositionHint.START;

  return locationData
    .map(({ location, positionHint }: SingleLocationData) => {
      const prevStartLineString = prevStartLine === location.start.line ? '' : String(location.start.line);
      prevStartLine = location.start.line;

      const prevStartColumnString = prevStartColumn === location.start.column ? '' : String(location.start.column);
      prevStartColumn = location.start.column;

      const prevEndLineString = prevEndLine === location.end.line ? '' : String(location.end.line);
      prevEndLine = location.end.line;

      const prevEndColumnString = prevEndColumn === location.end.column ? '' : String(location.end.column);
      prevEndColumn = location.end.column;

      const hint = positionHint ?? PositionHint.START;
      const prevHintString = prevHint === hint ? '' : String(hint);
      prevHint = hint;

      let result = '';
      if (prevStartLineString) {
        result += prevStartLineString;
      }

      result += ':';
      if (prevStartColumnString) {
        result += prevStartColumnString;
      }

      result += ':';
      if (prevEndLineString) {
        result += prevEndLineString;
      }

      result += ':';
      if (prevEndColumnString) {
        result += prevEndColumnString;
      }

      result += ':';
      if (prevHintString) {
        result += prevHintString;
      }

      result = result.replace(/:*$/, '');
      return result;
    })
    .join(';');
}

export const sourceMapToLocationData = (sourceMap: string): FullLocationData => {
  let prevStartLine = 0;
  let prevStartColumn = 0;
  let prevEndLine = 0;
  let prevEndColumn = 0;
  let prevHint: PositionHint = PositionHint.START;

  return sourceMap.split(';').map((entry: string) => {
    const [startLineStr, startColumnStr, endLineStr, endColumnStr, positionHintStr] = entry.split(':');

    const startLine = startLineStr ? Number(startLineStr) : prevStartLine;
    prevStartLine = startLine;

    const startColumn = startColumnStr ? Number(startColumnStr) : prevStartColumn;
    prevStartColumn = startColumn;

    const endLine = endLineStr ? Number(endLineStr) : prevEndLine;
    prevEndLine = endLine;

    const endColumn = endColumnStr ? Number(endColumnStr) : prevEndColumn;
    prevEndColumn = endColumn;

    const hint: PositionHint = parsePositionHint(positionHintStr) ?? prevHint;
    prevHint = hint;

    return {
      location: {
        start: { line: startLine, column: startColumn },
        end: { line: endLine, column: endColumn },
      },
      positionHint: hint,
    };
  });
};

const parsePositionHint = (hint: string): PositionHint | undefined => {
  if (hint === '1') return PositionHint.END;
  if (hint === '0') return PositionHint.START;
  return undefined;
};

const SOURCE_TAG_KIND_VALUES = new Set<string>(Object.values(SourceTagKind));

/*
 * Format: "startIndex:endIndex:kind;..." e.g. "14:16:fu;38:42:fu"
 * (currently only `fu` (For-Update) is supported as source tag kind)
 */
export function parseSourceTags(sourceTags: string): SourceTagEntry[] {
  if (!sourceTags) return [];
  return sourceTags.split(';').map((segment) => {
    const [startStr, endStr, kindStr] = segment.split(':');
    if (!SOURCE_TAG_KIND_VALUES.has(kindStr)) {
      throw new Error(`Unknown source tag kind: ${kindStr}`);
    }
    return { startIndex: Number(startStr), endIndex: Number(endStr), kind: kindStr as SourceTagKind };
  });
}

export function generateSourceTags(entries: SourceTagEntry[]): string {
  if (entries.length === 0) return '';
  return entries.map((entry) => `${entry.startIndex}:${entry.endIndex}:${entry.kind}`).join(';');
}

/*
 * Format: "startIp:endIp:name;..." — the runs where inlined callables' bodies were emitted within
 * one program, referencing each callable's debug frame by its (globally unique) name
 */
export function generateInlineRanges(entries: InlineRange[]): string {
  return entries
    .filter((entry) => entry.endIp >= entry.startIp) // a body optimised down to nothing leaves no run
    .map((entry) => `${entry.startIp}:${entry.endIp}:${entry.frame.name}`)
    .join(';');
}

export function parseAndResolveInlineRanges(inlineRanges?: string, frames?: readonly DebugFrame[]): InlineRange[] {
  if (!inlineRanges || !frames) return [];

  return parseInlineRanges(inlineRanges).flatMap(({ startIp, endIp, frameName }) => {
    const frame = frames.find((candidate) => candidate.name === frameName);
    return frame ? [{ startIp, endIp, frame }] : [];
  });
}

function parseInlineRanges(inlineRanges: string): { startIp: number; endIp: number; frameName: string }[] {
  if (!inlineRanges) return [];
  return inlineRanges.split(';').map((segment) => {
    const [startStr, endStr, frameName] = segment.split(':');
    return { startIp: Number(startStr), endIp: Number(endStr), frameName };
  });
}
