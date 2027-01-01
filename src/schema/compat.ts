/**
 * Compatibility engine.
 *
 * The core question is a subset test: "does every value the WRITER schema can
 * produce also validate against the READER schema?". Backward compatibility
 * (new schema can read old data) is `accepts(writer = old, reader = new)`;
 * forward compatibility (old consumers can read new data) is
 * `accepts(writer = new, reader = old)`.
 *
 * The checker is *sound by design*: when it answers "compatible", every
 * writer value is accepted by the reader. Where an exact answer would need
 * reasoning the engine does not do (regex inclusion, overlapping oneOf
 * branches), it errs towards reporting an issue. Soundness is enforced by a
 * property-based test that samples writer values for thousands of random
 * schema pairs the checker calls compatible.
 */
import { generate, seededRng } from './generator.js';
import { pointer, type Bound, type JsonType, type JsonValue, type SchemaNode, type TypedNode } from './model.js';
import { isValid } from './validator.js';

export type IssueCode =
  | 'SCHEMA_RESTRICTED'
  | 'VALUE_NOT_ALLOWED'
  | 'TYPE_NARROWED'
  | 'ENUM_ADDED'
  | 'ENUM_VALUE_REJECTED'
  | 'MIN_LENGTH_INCREASED'
  | 'MAX_LENGTH_DECREASED'
  | 'PATTERN_CHANGED'
  | 'FORMAT_CHANGED'
  | 'RANGE_NARROWED'
  | 'MULTIPLE_OF_CHANGED'
  | 'MIN_ITEMS_INCREASED'
  | 'MAX_ITEMS_DECREASED'
  | 'UNIQUE_ITEMS_ADDED'
  | 'REQUIRED_ADDED'
  | 'PROPERTY_NOT_ALLOWED'
  | 'OPEN_CONTENT_CONSTRAINED'
  | 'MIN_PROPERTIES_INCREASED'
  | 'MAX_PROPERTIES_DECREASED'
  | 'UNION_BRANCH_UNMATCHED'
  | 'ONEOF_AMBIGUOUS';

export interface Issue {
  code: IssueCode;
  /** JSON pointer into the schema where the incompatibility was found */
  path: string;
  message: string;
}

export function accepts(writer: SchemaNode, reader: SchemaNode, path = ''): Issue[] {
  const issues: Issue[] = [];
  check(writer, reader, path, issues);
  return issues;
}

function check(w: SchemaNode, r: SchemaNode, path: string, out: Issue[]): void {
  if (r.kind === 'any' || w.kind === 'never') return;
  if (w.kind === 'union') {
    w.options.forEach((opt, i) => {
      const sub: Issue[] = [];
      check(opt, r, path, sub);
      for (const s of sub) out.push({ ...s, message: `${s.message} (writer branch ${i})` });
    });
    return;
  }
  if (r.kind === 'never') {
    out.push({ code: 'VALUE_NOT_ALLOWED', path, message: 'reader allows no value here, writer does' });
    return;
  }
  if (w.kind === 'any') {
    out.push({
      code: 'SCHEMA_RESTRICTED',
      path,
      message: 'writer accepts any value here but reader constrains it',
    });
    return;
  }
  if (r.kind === 'union') {
    checkAgainstUnion(w, r.options, r.exclusive, path, out);
    return;
  }
  checkTyped(w, r, path, out);
}

function checkAgainstUnion(w: TypedNode, options: SchemaNode[], exclusive: boolean, path: string, out: Issue[]): void {
  // A writer enum can be checked value by value against the whole union.
  if (w.enumValues) {
    const reader: SchemaNode = { kind: 'union', exclusive, options };
    for (const v of w.enumValues) {
      if (!isValid(reader, v)) {
        out.push({ code: 'ENUM_VALUE_REJECTED', path, message: `writer enum value ${JSON.stringify(v)} is rejected` });
      }
    }
    return;
  }
  const results = options.map((o) => accepts(w, o, path));
  const acceptors = results.map((r, i) => (r.length === 0 ? i : -1)).filter((i) => i >= 0);
  if (acceptors.length === 0) {
    // Report the closest branch so the message is actionable.
    let best = 0;
    results.forEach((r, i) => {
      if (r.length < results[best]!.length) best = i;
    });
    out.push({
      code: 'UNION_BRANCH_UNMATCHED',
      path,
      message: `no reader ${exclusive ? 'oneOf' : 'anyOf'} branch accepts all writer values; closest is branch ${best}`,
    });
    for (const issue of results[best]!) out.push(issue);
    return;
  }
  if (exclusive) {
    const chosen = acceptors[0]!;
    const overlapping = options.map((o, i) => i).filter((i) => i !== chosen && !disjoint(w, options[i]!));
    if (acceptors.length > 1 || overlapping.length > 0) {
      out.push({
        code: 'ONEOF_AMBIGUOUS',
        path,
        message: `writer values may match reader oneOf branches ${[chosen, ...overlapping].join(', ')}; add a const discriminator`,
      });
    }
  }
}

function typeAllows(types: Set<JsonType>, t: JsonType): boolean {
  return types.has(t) || (t === 'integer' && types.has('number'));
}

/** Conservative disjointness test used to prove oneOf branches exclusive. */
export function disjoint(a: SchemaNode, b: SchemaNode): boolean {
  if (a.kind === 'never' || b.kind === 'never') return true;
  if (a.kind === 'union') return a.options.every((o) => disjoint(o, b));
  if (b.kind === 'union') return b.options.every((o) => disjoint(a, o));
  if (a.kind !== 'typed' || b.kind !== 'typed') return false;
  const shared = [...a.types].some((t) => typeAllows(b.types, t)) || [...b.types].some((t) => typeAllows(a.types, t));
  if (!shared) return true;
  if (a.enumValues && a.enumValues.every((v) => !isValid(b, v))) return true;
  if (b.enumValues && b.enumValues.every((v) => !isValid(a, v))) return true;
  // discriminator: both only objects, a property required by both with disjoint values
  const onlyObjects = (n: TypedNode) => n.types.size === 1 && n.types.has('object');
  if (onlyObjects(a) && onlyObjects(b)) {
    for (const name of a.object.required) {
      if (!b.object.required.has(name)) continue;
      const pa = a.object.properties.get(name) ?? a.object.additional;
      const pb = b.object.properties.get(name) ?? b.object.additional;
      if (pa.kind === 'typed' && pb.kind === 'typed' && (pa.enumValues || pb.enumValues) && disjoint(pa, pb)) {
        return true;
      }
    }
  }
  return false;
}

function finiteDomain(w: TypedNode): JsonValue[] | null {
  if (w.enumValues) return w.enumValues;
  const domain: JsonValue[] = [];
  for (const t of w.types) {
    if (t === 'null') domain.push(null);
    else if (t === 'boolean') domain.push(true, false);
    else return null;
  }
  return domain;
}

function lowerCovered(r: Bound | undefined, w: Bound | undefined, writerIntegerOnly: boolean): boolean {
  if (!r) return true;
  if (!w) return false;
  if (writerIntegerOnly) {
    const lowest = w.exclusive ? Math.floor(w.value) + 1 : Math.ceil(w.value);
    return r.exclusive ? lowest > r.value : lowest >= r.value;
  }
  if (r.value !== w.value) return r.value < w.value;
  return !r.exclusive || w.exclusive;
}

function upperCovered(r: Bound | undefined, w: Bound | undefined, writerIntegerOnly: boolean): boolean {
  if (!r) return true;
  if (!w) return false;
  if (writerIntegerOnly) {
    const highest = w.exclusive ? Math.ceil(w.value) - 1 : Math.floor(w.value);
    return r.exclusive ? highest < r.value : highest <= r.value;
  }
  if (r.value !== w.value) return r.value > w.value;
  return !r.exclusive || w.exclusive;
}

function isIntegerRatio(a: number, b: number): boolean {
  const q = a / b;
  return Math.abs(q - Math.round(q)) < 1e-9;
}

function fmtBound(b: Bound | undefined, side: 'lower' | 'upper'): string {
  if (!b) return side === 'lower' ? '-inf' : '+inf';
  return side === 'lower' ? `${b.exclusive ? '>' : '>='} ${b.value}` : `${b.exclusive ? '<' : '<='} ${b.value}`;
}

function checkTyped(w: TypedNode, r: TypedNode, path: string, out: Issue[]): void {
  // Finite writer domains (enums, null/boolean) are checked exactly.
  const domain = finiteDomain(w);
  if (domain) {
    for (const v of domain) {
      if (!isValid(w, v)) continue; // enum value the writer itself would reject
      if (!isValid(r, v)) {
        out.push({
          code: w.enumValues ? 'ENUM_VALUE_REJECTED' : 'TYPE_NARROWED',
          path,
          message: `writer value ${JSON.stringify(v)} is rejected by the reader`,
        });
      }
    }
    return;
  }

  for (const t of w.types) {
    if (!typeAllows(r.types, t)) {
      out.push({ code: 'TYPE_NARROWED', path, message: `reader no longer accepts type "${t}"` });
    }
  }
  if (r.enumValues) {
    out.push({ code: 'ENUM_ADDED', path, message: `reader restricts values to ${JSON.stringify(r.enumValues)}` });
    return;
  }
  const shares = (t: JsonType) => w.types.has(t) && typeAllows(r.types, t);

  if (shares('string')) {
    const ws = w.string;
    const rs = r.string;
    if (rs.minLength > ws.minLength) {
      out.push({ code: 'MIN_LENGTH_INCREASED', path, message: `minLength ${ws.minLength} -> ${rs.minLength}` });
    }
    if (rs.maxLength < ws.maxLength) {
      out.push({ code: 'MAX_LENGTH_DECREASED', path, message: `maxLength ${ws.maxLength} -> ${rs.maxLength}` });
    }
    if (rs.pattern !== undefined && rs.pattern !== ws.pattern) {
      out.push({
        code: 'PATTERN_CHANGED',
        path,
        message: `reader pattern ${JSON.stringify(rs.pattern)} differs from writer ${JSON.stringify(ws.pattern ?? null)}`,
      });
    }
    if (rs.format !== undefined && rs.format !== ws.format) {
      out.push({ code: 'FORMAT_CHANGED', path, message: `reader requires format "${rs.format}"` });
    }
  }

  const numeric = shares('number') || shares('integer');
  if (numeric) {
    const intOnly = !w.types.has('number');
    const wn = w.number;
    const rn = r.number;
    if (!lowerCovered(rn.lower, wn.lower, intOnly) || !upperCovered(rn.upper, wn.upper, intOnly)) {
      out.push({
        code: 'RANGE_NARROWED',
        path,
        message: `range [${fmtBound(wn.lower, 'lower')}, ${fmtBound(wn.upper, 'upper')}] -> [${fmtBound(rn.lower, 'lower')}, ${fmtBound(rn.upper, 'upper')}]`,
      });
    }
    if (rn.multipleOf !== undefined) {
      const ok =
        (wn.multipleOf !== undefined && isIntegerRatio(wn.multipleOf, rn.multipleOf)) ||
        (intOnly && isIntegerRatio(1, rn.multipleOf));
      if (!ok) {
        out.push({
          code: 'MULTIPLE_OF_CHANGED',
          path,
          message: `reader requires multipleOf ${rn.multipleOf} (writer ${wn.multipleOf ?? 'none'})`,
        });
      }
    }
  }

  if (shares('array')) {
    const wa = w.array;
    const ra = r.array;
    if (ra.minItems > wa.minItems) {
      out.push({ code: 'MIN_ITEMS_INCREASED', path, message: `minItems ${wa.minItems} -> ${ra.minItems}` });
    }
    if (ra.maxItems < wa.maxItems) {
      out.push({ code: 'MAX_ITEMS_DECREASED', path, message: `maxItems ${wa.maxItems} -> ${ra.maxItems}` });
    }
    if (ra.uniqueItems && !wa.uniqueItems && wa.maxItems > 1) {
      out.push({ code: 'UNIQUE_ITEMS_ADDED', path, message: 'reader requires unique items' });
    }
    if (wa.maxItems > 0) check(wa.items, ra.items, pointer(path, 'items'), out);
  }

  if (shares('object')) checkObject(w, r, path, out);
}

function checkObject(w: TypedNode, r: TypedNode, path: string, out: Issue[]): void {
  const wo = w.object;
  const ro = r.object;
  for (const req of ro.required) {
    if (!wo.required.has(req)) {
      out.push({
        code: 'REQUIRED_ADDED',
        path: pointer(path, 'required'),
        message: `reader requires "${req}" which the writer may omit`,
      });
    }
  }
  for (const [name, wp] of wo.properties) {
    const rp = ro.properties.get(name);
    const propPath = pointer(path, 'properties', name);
    if (rp) {
      check(wp, rp, propPath, out);
    } else if (ro.additional.kind === 'never') {
      if (wp.kind !== 'never') {
        out.push({
          code: 'PROPERTY_NOT_ALLOWED',
          path: propPath,
          message: `writer may send "${name}" but the reader is closed (additionalProperties: false)`,
        });
      }
    } else {
      check(wp, ro.additional, propPath, out);
    }
  }
  // Properties only the reader declares: an open writer may already be sending them with any shape.
  for (const [name, rp] of ro.properties) {
    if (wo.properties.has(name)) continue;
    const sub = accepts(wo.additional, rp, pointer(path, 'properties', name));
    if (sub.length > 0) {
      out.push({
        code: 'OPEN_CONTENT_CONSTRAINED',
        path: pointer(path, 'properties', name),
        message: `writer is open (additionalProperties) and may already send "${name}" with a shape the reader rejects; close the writer schema or declare "${name}" there`,
      });
    }
  }
  const addl = accepts(wo.additional, ro.additional, pointer(path, 'additionalProperties'));
  if (addl.length > 0) {
    if (ro.additional.kind === 'never') {
      out.push({
        code: 'PROPERTY_NOT_ALLOWED',
        path: pointer(path, 'additionalProperties'),
        message: 'reader closes the object (additionalProperties: false) but the writer allows extra properties',
      });
    } else {
      out.push(...addl);
    }
  }
  if (ro.minProperties > wo.minProperties) {
    out.push({
      code: 'MIN_PROPERTIES_INCREASED',
      path,
      message: `minProperties ${wo.minProperties} -> ${ro.minProperties}`,
    });
  }
  if (ro.maxProperties < wo.maxProperties) {
    out.push({
      code: 'MAX_PROPERTIES_DECREASED',
      path,
      message: `maxProperties ${wo.maxProperties} -> ${ro.maxProperties}`,
    });
  }
}

export function collectPropertyNames(node: SchemaNode, out = new Set<string>(), depth = 0): Set<string> {
  if (depth > 32) return out;
  if (node.kind === 'union') node.options.forEach((o) => collectPropertyNames(o, out, depth + 1));
  if (node.kind === 'typed') {
    for (const [name, sub] of node.object.properties) {
      out.add(name);
      collectPropertyNames(sub, out, depth + 1);
    }
    for (const r of node.object.required) out.add(r);
    collectPropertyNames(node.array.items, out, depth + 1);
    collectPropertyNames(node.object.additional, out, depth + 1);
  }
  return out;
}

/**
 * Search for a concrete writer value that the reader rejects. Used to attach
 * an example payload to every incompatibility report. Deterministic for a
 * given seed; returns undefined if no witness was found in the budget (which
 * does NOT prove compatibility; the static checker is the authority).
 */
export function findWitness(
  writer: SchemaNode,
  reader: SchemaNode,
  opts: { samples?: number; seed?: number } = {},
): JsonValue | undefined {
  const rng = seededRng(opts.seed ?? 0x5eed);
  const hintKeys = [...collectPropertyNames(reader)];
  const samples = opts.samples ?? 400;
  const isWitness = (v: JsonValue) => isValid(writer, v) && !isValid(reader, v);
  for (let i = 0; i < samples; i++) {
    const v = generate(writer, rng, { hintKeys });
    if (v !== undefined && !isValid(reader, v)) return shrink(v, isWitness);
  }
  return undefined;
}

/**
 * Greedy delta-debugging shrinker: repeatedly try dropping object keys and
 * array elements (outermost first, then recursively) while the value is
 * still a witness. Produces minimal, readable counterexamples.
 */
export function shrink(value: JsonValue, keep: (v: JsonValue) => boolean, budget = 500): JsonValue {
  let current = value;
  let steps = 0;
  const attempt = (candidate: JsonValue): boolean => {
    if (steps++ > budget) return false;
    if (keep(candidate)) {
      current = candidate;
      return true;
    }
    return false;
  };
  // Rebuild `root` with the node at `path` replaced.
  const replaceAt = (root: JsonValue, path: (string | number)[], next: JsonValue): JsonValue => {
    if (path.length === 0) return next;
    const [head, ...rest] = path;
    if (Array.isArray(root)) {
      const copy = root.slice();
      copy[head as number] = replaceAt(root[head as number]!, rest, next);
      return copy;
    }
    const obj = root as Record<string, JsonValue>;
    return { ...obj, [head as string]: replaceAt(obj[head as string]!, rest, next) };
  };
  const getAt = (root: JsonValue, path: (string | number)[]): JsonValue =>
    path.reduce<JsonValue>((node, k) => (node as Record<string | number, JsonValue>)[k]!, root);

  const visit = (path: (string | number)[]): void => {
    let progress = true;
    while (progress && steps <= budget) {
      progress = false;
      const node = getAt(current, path);
      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) {
          const next = node.filter((_, j) => j !== i);
          if (attempt(replaceAt(current, path, next))) {
            progress = true;
            break;
          }
        }
      } else if (node !== null && typeof node === 'object') {
        for (const k of Object.keys(node)) {
          const { [k]: _drop, ...rest } = node;
          if (attempt(replaceAt(current, path, rest))) {
            progress = true;
            break;
          }
        }
      }
    }
    const node = getAt(current, path);
    if (Array.isArray(node)) node.forEach((_, i) => visit([...path, i]));
    else if (node !== null && typeof node === 'object') Object.keys(node).forEach((k) => visit([...path, k]));
  };
  visit([]);
  return current;
}

// ---------------------------------------------------------------------------
// Compatibility modes

export const COMPATIBILITY_MODES = [
  'NONE',
  'BACKWARD',
  'BACKWARD_TRANSITIVE',
  'FORWARD',
  'FORWARD_TRANSITIVE',
  'FULL',
  'FULL_TRANSITIVE',
] as const;
export type CompatibilityMode = (typeof COMPATIBILITY_MODES)[number];

export interface PriorVersion {
  version: number;
  node: SchemaNode;
}

export interface PairResult {
  againstVersion: number;
  direction: 'backward' | 'forward';
  issues: Issue[];
  /** example payload that demonstrates the break, when one was found */
  witness?: JsonValue;
}

export interface CompatibilityReport {
  mode: CompatibilityMode;
  compatible: boolean;
  checkedVersions: number[];
  results: PairResult[];
}

/**
 * Evaluate a candidate schema against prior versions (ordered oldest to
 * newest) under a compatibility mode.
 */
export function evaluate(
  mode: CompatibilityMode,
  candidate: SchemaNode,
  priors: PriorVersion[],
  opts: { witnesses?: boolean } = {},
): CompatibilityReport {
  const witnesses = opts.witnesses ?? true;
  if (mode === 'NONE' || priors.length === 0) {
    return { mode, compatible: true, checkedVersions: [], results: [] };
  }
  const transitive = mode.endsWith('_TRANSITIVE');
  const against = transitive ? priors : [priors[priors.length - 1]!];
  const directions: ('backward' | 'forward')[] = mode.startsWith('BACKWARD')
    ? ['backward']
    : mode.startsWith('FORWARD')
      ? ['forward']
      : ['backward', 'forward'];
  const results: PairResult[] = [];
  for (const prior of against) {
    for (const direction of directions) {
      const [writer, reader] = direction === 'backward' ? [prior.node, candidate] : [candidate, prior.node];
      const issues = accepts(writer, reader);
      const result: PairResult = { againstVersion: prior.version, direction, issues };
      if (issues.length > 0 && witnesses) {
        const witness = findWitness(writer, reader);
        if (witness !== undefined) result.witness = witness;
      }
      results.push(result);
    }
  }
  return {
    mode,
    compatible: results.every((r) => r.issues.length === 0),
    checkedVersions: against.map((p) => p.version),
    results,
  };
}
