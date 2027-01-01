import { canonicalJson } from './canonical.js';
import { pointer, type JsonValue } from './model.js';

export interface Change {
  op: 'added' | 'removed' | 'changed';
  path: string;
  before?: JsonValue;
  after?: JsonValue;
}

const isObj = (v: JsonValue): v is Record<string, JsonValue> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Structural diff of two schema documents as JSON-pointer changes. Arrays of
 * scalars (enum, required, type) are compared as sets so reordering is not
 * reported as a change.
 */
export function diffSchemas(before: JsonValue, after: JsonValue, path = ''): Change[] {
  const changes: Change[] = [];
  walk(before, after, path, changes);
  return changes;
}

function isScalarArray(v: JsonValue): v is JsonValue[] {
  return Array.isArray(v) && v.every((x) => x === null || typeof x !== 'object');
}

function walk(a: JsonValue, b: JsonValue, path: string, out: Change[]): void {
  if (isObj(a) && isObj(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of [...keys].sort()) {
      const p = pointer(path, k);
      if (!Object.hasOwn(b, k)) out.push({ op: 'removed', path: p, before: a[k]! });
      else if (!Object.hasOwn(a, k)) out.push({ op: 'added', path: p, after: b[k]! });
      else walk(a[k]!, b[k]!, p, out);
    }
    return;
  }
  if (isScalarArray(a) && isScalarArray(b)) {
    const as = new Map(a.map((x) => [canonicalJson(x), x]));
    const bs = new Map(b.map((x) => [canonicalJson(x), x]));
    for (const [k, v] of as) if (!bs.has(k)) out.push({ op: 'removed', path: pointer(path, '-'), before: v });
    for (const [k, v] of bs) if (!as.has(k)) out.push({ op: 'added', path: pointer(path, '-'), after: v });
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) {
      const p = pointer(path, i);
      if (i >= b.length) out.push({ op: 'removed', path: p, before: a[i]! });
      else if (i >= a.length) out.push({ op: 'added', path: p, after: b[i]! });
      else walk(a[i]!, b[i]!, p, out);
    }
    return;
  }
  if (canonicalJson(a) !== canonicalJson(b)) out.push({ op: 'changed', path, before: a, after: b });
}
