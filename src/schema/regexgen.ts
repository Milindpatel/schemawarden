/**
 * Tiny generator of strings that match a regular expression.
 *
 * Supports the subset that appears in real-world schema patterns: literals,
 * escapes (\d \w \s \. …), character classes with ranges and negation, `.`,
 * groups with alternation, and the quantifiers ? * + {n} {n,} {n,m}. Anchors
 * are honoured by construction. Anything else (look-around, back-references,
 * Unicode property escapes) makes `compile` return null and callers fall back
 * to other strategies. Generated strings are always re-checked with the real
 * RegExp engine before use, so a bug here can cost coverage but not soundness.
 */

type Rng = () => number;

type Node =
  | { t: 'lit'; ch: string }
  | { t: 'set'; chars: string[] }
  | { t: 'seq'; items: Node[] }
  | { t: 'alt'; options: Node[] }
  | { t: 'rep'; node: Node; min: number; max: number };

const DIGITS = '0123456789'.split('');
const LOWER = 'abcdefghijklmnopqrstuvwxyz'.split('');
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const WORD = [...DIGITS, ...LOWER, ...UPPER, '_'];
const SPACE = [' ', '\t'];
const PRINTABLE: string[] = [];
for (let c = 32; c < 127; c++) PRINTABLE.push(String.fromCharCode(c));

class Unsupported extends Error {}

export interface CompiledPattern {
  anchoredStart: boolean;
  anchoredEnd: boolean;
  node: Node;
}

export function compile(pattern: string): CompiledPattern | null {
  let i = 0;
  const src = pattern;

  function peek(): string | undefined {
    return src[i];
  }

  function parseAlt(): Node {
    const options: Node[] = [parseSeq()];
    while (peek() === '|') {
      i++;
      options.push(parseSeq());
    }
    return options.length === 1 ? options[0]! : { t: 'alt', options };
  }

  function parseSeq(): Node {
    const items: Node[] = [];
    while (i < src.length && peek() !== '|' && peek() !== ')') {
      if (peek() === '^' || peek() === '$') {
        // interior anchors only appear in alternations like ^a$|^b$; treat as no-ops
        i++;
        continue;
      }
      let atom = parseAtom();
      atom = parseQuantifier(atom);
      items.push(atom);
    }
    return { t: 'seq', items };
  }

  function parseQuantifier(atom: Node): Node {
    const c = peek();
    let min: number;
    let max: number;
    if (c === '?') [min, max] = [0, 1];
    else if (c === '*') [min, max] = [0, 4];
    else if (c === '+') [min, max] = [1, 5];
    else if (c === '{') {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(src.slice(i));
      if (!m) throw new Unsupported();
      min = Number(m[1]);
      max = m[2] === undefined ? min : m[3] === '' ? min + 4 : Number(m[3]);
      i += m[0].length - 1;
    } else return atom;
    i++;
    if (peek() === '?') i++; // lazy modifier makes no difference for generation
    return { t: 'rep', node: atom, min, max };
  }

  function escapeSet(c: string): string[] | null {
    switch (c) {
      case 'd':
        return DIGITS;
      case 'w':
        return WORD;
      case 's':
        return SPACE;
      case 'D':
        return PRINTABLE.filter((x) => !DIGITS.includes(x));
      case 'W':
        return PRINTABLE.filter((x) => !WORD.includes(x));
      case 'S':
        return PRINTABLE.filter((x) => x !== ' ');
      default:
        return null;
    }
  }

  function parseEscape(): string[] {
    i++; // backslash
    const c = src[i++];
    if (c === undefined) throw new Unsupported();
    const set = escapeSet(c);
    if (set) return set;
    if (/[bBpPk1-9uxc]/.test(c)) throw new Unsupported();
    if (c === 'n') return ['\n'];
    if (c === 't') return ['\t'];
    return [c];
  }

  function parseClass(): Node {
    i++; // [
    let negate = false;
    if (peek() === '^') {
      negate = true;
      i++;
    }
    const chars = new Set<string>();
    let first = true;
    while (i < src.length && (peek() !== ']' || first)) {
      first = false;
      let start: string[];
      if (peek() === '\\') start = parseEscape();
      else start = [src[i++]!];
      if (start.length === 1 && peek() === '-' && src[i + 1] !== undefined && src[i + 1] !== ']') {
        i++;
        const endCh = peek() === '\\' ? parseEscape() : [src[i++]!];
        if (endCh.length !== 1) throw new Unsupported();
        const a = start[0]!.codePointAt(0)!;
        const b = endCh[0]!.codePointAt(0)!;
        if (b < a || b - a > 2000) throw new Unsupported();
        for (let c = a; c <= b; c++) chars.add(String.fromCodePoint(c));
      } else {
        for (const ch of start) chars.add(ch);
      }
    }
    if (peek() !== ']') throw new Unsupported();
    i++;
    const list = negate ? PRINTABLE.filter((c) => !chars.has(c)) : [...chars];
    if (list.length === 0) throw new Unsupported();
    return { t: 'set', chars: list };
  }

  function parseAtom(): Node {
    const c = peek()!;
    if (c === '(') {
      i++;
      if (peek() === '?') {
        if (src[i + 1] === ':') i += 2;
        else throw new Unsupported(); // look-around / named groups
      }
      const inner = parseAlt();
      if (peek() !== ')') throw new Unsupported();
      i++;
      return inner;
    }
    if (c === '[') return parseClass();
    if (c === '\\') return { t: 'set', chars: parseEscape() };
    if (c === '.') {
      i++;
      return { t: 'set', chars: PRINTABLE };
    }
    if ('*+?{}'.includes(c)) throw new Unsupported();
    i++;
    return { t: 'lit', ch: c };
  }

  try {
    const anchoredStart = src.startsWith('^');
    const anchoredEnd = src.endsWith('$') && !src.endsWith('\\$');
    // ^ and $ are consumed as no-ops by parseSeq; the generated string is the
    // whole match, so anchors hold by construction.
    i = 0;
    const node = parseAlt();
    if (i !== src.length) throw new Unsupported();
    return { anchoredStart, anchoredEnd, node };
  } catch (e) {
    if (e instanceof Unsupported) return null;
    throw e;
  }
}

function gen(node: Node, rng: Rng, out: string[]): void {
  switch (node.t) {
    case 'lit':
      out.push(node.ch);
      return;
    case 'set':
      out.push(node.chars[Math.floor(rng() * node.chars.length)]!);
      return;
    case 'seq':
      for (const n of node.items) gen(n, rng, out);
      return;
    case 'alt':
      gen(node.options[Math.floor(rng() * node.options.length)]!, rng, out);
      return;
    case 'rep': {
      const n = node.min + Math.floor(rng() * (node.max - node.min + 1));
      for (let k = 0; k < n; k++) gen(node.node, rng, out);
    }
  }
}

/** Generate a candidate string for `pattern`, or null when unsupported. */
export function generateMatching(pattern: string, rng: Rng): string | null {
  const compiled = compile(pattern);
  if (!compiled) return null;
  const out: string[] = [];
  gen(compiled.node, rng, out);
  return out.join('');
}
