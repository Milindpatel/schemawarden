import { generateMatching } from './regexgen.js';
import { isValid } from './validator.js';
import type { JsonType, JsonValue, SchemaNode, TypedNode } from './model.js';

export type Rng = () => number;

/** mulberry32: small, fast, seedable PRNG so every fuzz failure is replayable. */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface GenerateOptions {
  /**
   * Property names to prefer when inventing additional properties. The
   * witness search passes the reader's property names here: an open writer
   * schema can emit *any* key, and the keys that matter are the ones the
   * reader constrains.
   */
  hintKeys?: string[];
  maxDepth?: number;
  attempts?: number;
}

const pick = <T>(rng: Rng, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)]!;

/**
 * Generate a value accepted by `node`, biased towards boundary values.
 * Returns undefined when no value could be found (e.g. `false` schemas or
 * unsatisfiable constraint combinations). Every returned value has been
 * checked with the validator, so callers can rely on it being valid.
 */
export function generate(node: SchemaNode, rng: Rng, opts: GenerateOptions = {}): JsonValue | undefined {
  const ctx: Ctx = {
    rng,
    hintKeys: opts.hintKeys ?? [],
    maxDepth: opts.maxDepth ?? 6,
    attempts: opts.attempts ?? 12,
  };
  return gen(node, ctx, 0);
}

interface Ctx {
  rng: Rng;
  hintKeys: string[];
  maxDepth: number;
  attempts: number;
}

function gen(node: SchemaNode, ctx: Ctx, depth: number): JsonValue | undefined {
  for (let attempt = 0; attempt < ctx.attempts; attempt++) {
    const v = candidate(node, ctx, depth);
    if (v !== undefined && isValid(node, v)) return v;
  }
  return undefined;
}

function candidate(node: SchemaNode, ctx: Ctx, depth: number): JsonValue | undefined {
  switch (node.kind) {
    case 'never':
      return undefined;
    case 'any':
      return anyValue(ctx, depth);
    case 'union':
      return gen(pick(ctx.rng, node.options), ctx, depth + 1);
    case 'typed':
      return typedCandidate(node, ctx, depth);
  }
}

function anyValue(ctx: Ctx, depth: number): JsonValue {
  const r = ctx.rng();
  if (depth >= ctx.maxDepth || r < 0.7) {
    return pick<JsonValue>(ctx.rng, [null, true, false, 0, -1, 1.5, 42, '', 'x', 'any-value']);
  }
  if (r < 0.85) return [anyValue(ctx, depth + 1)];
  return { k: anyValue(ctx, depth + 1) };
}

function typedCandidate(node: TypedNode, ctx: Ctx, depth: number): JsonValue | undefined {
  if (node.enumValues) {
    if (node.enumValues.length === 0) return undefined;
    return pick(ctx.rng, node.enumValues);
  }
  let types = [...node.types];
  if (depth >= ctx.maxDepth) {
    const scalar = types.filter((t) => t !== 'array' && t !== 'object');
    if (scalar.length) types = scalar;
  }
  const t: JsonType = pick(ctx.rng, types);
  switch (t) {
    case 'null':
      return null;
    case 'boolean':
      return ctx.rng() < 0.5;
    case 'integer':
    case 'number':
      return numberCandidate(node, t === 'integer', ctx);
    case 'string':
      return stringCandidate(node, ctx);
    case 'array':
      return arrayCandidate(node, ctx, depth);
    case 'object':
      return objectCandidate(node, ctx, depth);
  }
}

function numberCandidate(node: TypedNode, integer: boolean, ctx: Ctx): number {
  const { lower, upper, multipleOf } = node.number;
  const lo = lower ? lower.value : -1000;
  const hi = upper ? upper.value : 1000;
  const cands: number[] = [0, 1, -1, 7, -7, 1000000];
  if (lower) cands.push(lower.value, lower.value + 1, lower.value + 0.5, lower.value - 1);
  if (upper) cands.push(upper.value, upper.value - 1, upper.value - 0.5, upper.value + 1);
  cands.push(lo + ctx.rng() * (hi - lo));
  if (multipleOf) {
    const base = pick(ctx.rng, cands);
    cands.push(Math.ceil(base / multipleOf) * multipleOf, Math.floor(base / multipleOf) * multipleOf);
    if (lower) cands.push(Math.ceil(lower.value / multipleOf) * multipleOf);
    if (upper) cands.push(Math.floor(upper.value / multipleOf) * multipleOf);
  }
  let v = pick(ctx.rng, cands);
  if (integer) v = ctx.rng() < 0.5 ? Math.ceil(v) : Math.floor(v);
  else if (ctx.rng() < 0.3) v = v + 0.25;
  return Object.is(v, -0) ? 0 : v;
}

function stringCandidate(node: TypedNode, ctx: Ctx): string | undefined {
  const s = node.string;
  if (s.pattern !== undefined) {
    const m = generateMatching(s.pattern, ctx.rng);
    if (m !== null) return m;
  }
  if (s.format) {
    const formats: Record<string, string[]> = {
      'date-time': ['2027-01-01T00:00:00Z', '1999-12-31T23:59:59.5+05:30'],
      date: ['2027-01-01', '2000-02-29'],
      email: ['a@example.com', 'first.last@sub.example.org'],
      uuid: ['3b241101-e2bb-4255-8caf-4136c566a962'],
      uri: ['https://example.com/x', 'urn:isbn:0451450523'],
    };
    const list = formats[s.format];
    if (list) return pick(ctx.rng, list);
  }
  const max = Number.isFinite(s.maxLength) ? s.maxLength : s.minLength + 12;
  const lens = [s.minLength, max, s.minLength + Math.floor(ctx.rng() * (max - s.minLength + 1))];
  const len = pick(ctx.rng, lens);
  const alphabet = 'abcXYZ019 _-é';
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[Math.floor(ctx.rng() * alphabet.length)];
  return out;
}

function arrayCandidate(node: TypedNode, ctx: Ctx, depth: number): JsonValue[] | undefined {
  const a = node.array;
  const max = Number.isFinite(a.maxItems) ? a.maxItems : a.minItems + 3;
  const len = pick(ctx.rng, [a.minItems, max, a.minItems + Math.floor(ctx.rng() * (max - a.minItems + 1))]);
  const out: JsonValue[] = [];
  for (let i = 0; i < len; i++) {
    const v = gen(a.items, ctx, depth + 1);
    if (v === undefined) return len === a.minItems && i === 0 && a.minItems === 0 ? [] : undefined;
    out.push(v);
  }
  return out;
}

function objectCandidate(node: TypedNode, ctx: Ctx, depth: number): JsonValue | undefined {
  const o = node.object;
  const out: Record<string, JsonValue> = {};
  for (const [name, sub] of o.properties) {
    const required = o.required.has(name);
    if (!required && ctx.rng() < 0.4) continue;
    const v = gen(sub, ctx, depth + 1);
    if (v === undefined) {
      if (required) return undefined;
      continue;
    }
    out[name] = v;
  }
  // required properties not declared in `properties` come from additionalProperties
  for (const r of o.required) {
    if (Object.hasOwn(out, r)) continue;
    const v = gen(o.additional, ctx, depth + 1);
    if (v === undefined) return undefined;
    out[r] = v;
  }
  if (o.additional.kind !== 'never' && ctx.rng() < 0.5) {
    const extras = 1 + Math.floor(ctx.rng() * 2);
    for (let i = 0; i < extras; i++) {
      const pool = ctx.hintKeys.filter((k) => !o.properties.has(k));
      const key = pool.length && ctx.rng() < 0.8 ? pick(ctx.rng, pool) : `extra_${Math.floor(ctx.rng() * 1000)}`;
      if (o.properties.has(key) || Object.hasOwn(out, key)) continue;
      const v = gen(o.additional, ctx, depth + 1);
      if (v !== undefined) out[key] = v;
    }
  }
  return out;
}
