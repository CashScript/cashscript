// Structured terms: the JSON form of a symbolic value, next to its text. Aliased sub-values become `ref` terms with
// the same names as in the text, so `definitions` and `definitionTerms` explain the same names.
import { castOperation } from './classify.js';
import type { Term } from './types.js';
import { RenderContext, SymValue } from './values.js';

export function toTerm(v: SymValue, rc: RenderContext, top = false): Term {
  if (rc.aliases && v.alias && !top) return { t: 'ref', name: rc.aliases.use(v) };
  const sub = (x: SymValue): Term => toTerm(x, rc);
  switch (v.t) {
    case 'int':
      return { t: 'int', value: v.v.toString() };
    case 'bytes':
      return { t: 'bytes', hex: v.v };
    case 'bool':
      return { t: 'bool', value: v.v };
    case 'str':
      return { t: 'string', value: v.v };
    case 'const':
      return { t: 'constant', name: v.name, value: sub(v.val) };
    case 'param':
      return { t: 'parameter', name: v.name, kind: v.kind, type: v.type };
    case 'activeIndex':
      return { t: 'activeInputIndex' };
    case 'nullary':
      return { t: 'global', name: v.op };
    case 'intro':
      return { t: 'field', io: v.io, field: v.field, index: sub(v.idx) };
    case 'un':
      return { t: 'unary', op: v.op, operand: sub(v.e) };
    case 'bin':
      return { t: 'binary', op: v.op, left: sub(v.l), right: sub(v.r) };
    case 'split':
      return { t: 'split', value: sub(v.e), at: sub(v.at), part: v.part };
    case 'slice':
      return { t: 'slice', value: sub(v.e), start: sub(v.s), end: sub(v.end) };
    case 'cast':
      return { t: 'cast', cast: castOperation(v), value: sub(v.e) };
    case 'call':
      return { t: 'call', name: v.fn, args: v.args.map(sub) };
    case 'new':
      return { t: 'new', name: v.cls, args: v.args.map(sub) };
    case 'array':
      return { t: 'array', elements: v.els.map(sub) };
    case 'ite':
      return { t: 'if', condition: sub(v.c), then: sub(v.a), else: sub(v.b) };
    case 'loopVariable':
      return v.isCounter
        ? { t: 'loopCounter', name: v.name, loopLine: v.loop.line, loopId: v.loop.id }
        : { t: 'unknown', text: v.name };
    case 'loopResult':
      return { t: 'unknown', text: `${v.name} after the loop at line ${v.loop.line}` };
    case 'opaque':
      return { t: 'unknown', text: v.text };
    default:
      return { t: 'unknown', text: 'tuple' };
  }
}
