/**
 * Property-based soundness test for the compatibility checker.
 *
 * For thousands of random (schema, mutated schema) pairs: whenever the
 * checker says "writer ⊆ reader", sample many writer values and require that
 * the reader's validator accepts every one of them. A failure prints the seed
 * and both schemas so it can be replayed deterministically.
 */
import { describe, expect, it } from 'vitest';
import {
  accepts,
  collectPropertyNames,
  findWitness,
  generate,
  isValid,
  parseSchema,
  seededRng,
  type JsonValue,
  type Rng,
} from '../../src/schema/index.js';

type Raw = Record<string, JsonValue> | boolean;

const pick = <T>(rng: Rng, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)]!;
const chance = (rng: Rng, p: number) => rng() < p;
const NAMES = ['id', 'name', 'qty', 'tags', 'kind', 'meta'];

function randomSchema(rng: Rng, depth: number): Raw {
  const r = rng();
  if (r < 0.03) return true;
  if (depth <= 0 || r < 0.45) return randomScalar(rng);
  if (r < 0.6) {
    const s: Record<string, JsonValue> = { type: 'array', items: randomSchema(rng, depth - 1) as JsonValue };
    if (chance(rng, 0.3)) s.minItems = Math.floor(rng() * 2);
    if (chance(rng, 0.3)) s.maxItems = 1 + Math.floor(rng() * 3);
    if (chance(rng, 0.15)) s.uniqueItems = true;
    return s;
  }
  if (r < 0.92) {
    const props: Record<string, JsonValue> = {};
    const names = NAMES.filter(() => chance(rng, 0.45));
    for (const n of names) props[n] = randomSchema(rng, depth - 1) as JsonValue;
    const s: Record<string, JsonValue> = { type: 'object', properties: props };
    const req = names.filter(() => chance(rng, 0.4));
    if (req.length) s.required = req;
    const addl = rng();
    if (addl < 0.35) s.additionalProperties = false;
    else if (addl < 0.5) s.additionalProperties = randomScalar(rng) as JsonValue;
    return s;
  }
  const n = 2 + Math.floor(rng() * 2);
  const opts = Array.from({ length: n }, () => randomSchema(rng, depth - 1) as JsonValue);
  return chance(rng, 0.5) ? { anyOf: opts } : { oneOf: opts };
}

function randomScalar(rng: Rng): Raw {
  const t = pick(rng, ['string', 'integer', 'number', 'boolean', 'null', 'enum', 'multi'] as const);
  switch (t) {
    case 'string': {
      const s: Record<string, JsonValue> = { type: 'string' };
      if (chance(rng, 0.3)) s.minLength = Math.floor(rng() * 3);
      if (chance(rng, 0.3)) s.maxLength = 2 + Math.floor(rng() * 6);
      if (chance(rng, 0.15)) s.pattern = pick(rng, ['^[a-c]+$', '^x', '\\d']);
      if (chance(rng, 0.1)) s.format = pick(rng, ['date', 'email']);
      return s;
    }
    case 'integer':
    case 'number': {
      const s: Record<string, JsonValue> = { type: t };
      if (chance(rng, 0.4)) s[chance(rng, 0.5) ? 'minimum' : 'exclusiveMinimum'] = pick(rng, [-10, 0, 0.5, 1, 3]);
      if (chance(rng, 0.4)) s[chance(rng, 0.5) ? 'maximum' : 'exclusiveMaximum'] = pick(rng, [5, 9.5, 10, 100]);
      if (chance(rng, 0.2)) s.multipleOf = pick(rng, [0.5, 1, 2, 3, 4]);
      return s;
    }
    case 'boolean':
      return { type: 'boolean' };
    case 'null':
      return { type: 'null' };
    case 'enum':
      return {
        enum: NAMES.filter(() => chance(rng, 0.4))
          .concat(['x'])
          .slice(0, 1 + Math.floor(rng() * 4)),
      };
    case 'multi':
      return {
        type: pick(rng, [
          ['string', 'null'],
          ['integer', 'string'],
          ['number', 'boolean'],
        ]),
      };
  }
}

/** Apply one or two realistic schema-evolution edits. */
function mutate(rng: Rng, raw: Raw, depth = 0): Raw {
  if (typeof raw === 'boolean') return chance(rng, 0.5) ? randomScalar(rng) : raw;
  const s: Record<string, JsonValue> = structuredClone(raw);
  const props = s.properties as Record<string, JsonValue> | undefined;
  const edits = [
    () => {
      if (props && Object.keys(props).length && depth < 3) {
        const k = pick(rng, Object.keys(props));
        props[k] = mutate(rng, props[k] as Raw, depth + 1) as JsonValue;
      }
    },
    () => props && (props[pick(rng, NAMES)] = randomScalar(rng) as JsonValue),
    () => props && delete props[pick(rng, Object.keys(props).concat('none'))],
    () => {
      if (!props) return;
      const req = (s.required as string[] | undefined) ?? [];
      s.required = chance(rng, 0.5) ? [...new Set([...req, pick(rng, NAMES)])] : req.slice(1);
    },
    () => {
      if (s.type === 'object') s.additionalProperties = pick<JsonValue>(rng, [false, true, { type: 'string' }]);
    },
    () => s.items !== undefined && depth < 3 && (s.items = mutate(rng, s.items as Raw, depth + 1) as JsonValue),
    () => (s.maxLength = pick(rng, [1, 3, 8])),
    () => (s.minLength = pick(rng, [0, 1, 4])),
    () => (s.minimum = pick(rng, [-20, 0, 1, 2])),
    () => (s.maximum = pick(rng, [4, 10, 1000])),
    () => delete s.minimum,
    () => delete s.maxItems,
    () => s.enum && (s.enum = [...(s.enum as JsonValue[]), 'added']),
    () => Array.isArray(s.enum) && s.enum.length > 1 && (s.enum = (s.enum as JsonValue[]).slice(1)),
    () => {
      if (s.type === 'integer') s.type = 'number';
      else if (s.type === 'number') s.type = 'integer';
      else if (typeof s.type === 'string') s.type = [s.type, 'null'];
    },
    () => {
      const list = (s.anyOf ?? s.oneOf) as JsonValue[] | undefined;
      if (list && depth < 3) {
        const i = Math.floor(rng() * list.length);
        list[i] = mutate(rng, list[i] as Raw, depth + 1) as JsonValue;
      }
    },
  ];
  const n = 1 + Math.floor(rng() * 2);
  for (let i = 0; i < n; i++) pick(rng, edits)();
  return s;
}

describe('compatibility checker soundness (property-based)', () => {
  const PAIRS = Number(process.env.FUZZ_PAIRS ?? 2500);
  const SAMPLES = 40;

  it(`never calls a breaking change compatible (${PAIRS} random pairs)`, () => {
    let compatiblePairs = 0;
    let incompatiblePairs = 0;
    let witnessed = 0;
    let samplesChecked = 0;
    for (let seed = 1; seed <= PAIRS; seed++) {
      const rng = seededRng(seed);
      const a = randomSchema(rng, 3);
      const b = mutate(rng, a);
      // both directions: each is a (writer, reader) pair
      for (const [wRaw, rRaw] of [
        [a, b],
        [b, a],
      ] as const) {
        let writer, reader;
        try {
          writer = parseSchema(wRaw);
          reader = parseSchema(rRaw);
        } catch {
          continue; // mutations can create invalid combos (e.g. minLength > maxLength is still valid; bad enum)
        }
        const issues = accepts(writer, reader);
        if (issues.length === 0) {
          compatiblePairs++;
          const gen = seededRng(seed * 7919);
          const hintKeys = [...collectPropertyNames(reader)];
          for (let i = 0; i < SAMPLES; i++) {
            const v = generate(writer, gen, { hintKeys });
            if (v === undefined) continue;
            samplesChecked++;
            if (!isValid(reader, v)) {
              throw new Error(
                `UNSOUND (seed ${seed}): checker said compatible but reader rejects ${JSON.stringify(v)}\n` +
                  `writer=${JSON.stringify(wRaw)}\nreader=${JSON.stringify(rRaw)}`,
              );
            }
          }
        } else {
          incompatiblePairs++;
          if (findWitness(writer, reader, { samples: 80, seed }) !== undefined) witnessed++;
        }
      }
    }
    // keep the test honest: it must exercise plenty of both verdicts
    expect(compatiblePairs).toBeGreaterThan(PAIRS * 0.3);
    expect(incompatiblePairs).toBeGreaterThan(PAIRS * 0.3);
    expect(samplesChecked).toBeGreaterThan(compatiblePairs * 10);
    // precision signal: most reported breaks come with a concrete counterexample
    expect(witnessed / incompatiblePairs).toBeGreaterThan(0.5);
    console.log(
      `soundness: ${compatiblePairs} compatible pairs, ${samplesChecked} samples verified; ` +
        `${incompatiblePairs} incompatible pairs, ${((100 * witnessed) / incompatiblePairs).toFixed(1)}% with a witness`,
    );
  });
});
