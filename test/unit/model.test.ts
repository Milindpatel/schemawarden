import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  diffSchemas,
  fingerprint,
  generate,
  isValid,
  parseSchema,
  SchemaParseError,
  seededRng,
  validate,
} from '../../src/schema/index.js';
import { generateMatching } from '../../src/schema/regexgen.js';

describe('canonical JSON', () => {
  it('is independent of key order and whitespace', () => {
    const a = { b: 1, a: [true, { y: null, x: 'é' }] };
    const b = JSON.parse('{ "a": [true, {"x":"é","y":null}], "b": 1.0 }');
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(fingerprint(a)).toBe(fingerprint(b));
    expect(canonicalJson(a)).toBe('{"a":[true,{"x":"é","y":null}],"b":1}');
  });
});

describe('parser', () => {
  it('rejects keywords it cannot reason about instead of ignoring them', () => {
    expect(() => parseSchema({ type: 'object', patternProperties: {} })).toThrow(
      /unsupported keyword "patternProperties"/,
    );
    expect(() => parseSchema({ if: {}, then: {} })).toThrow(SchemaParseError);
    expect(() => parseSchema({ allOf: [{}] })).toThrow(/allOf/);
  });
  it('accepts annotations', () => {
    expect(() => parseSchema({ title: 'x', description: 'y', examples: [1], type: 'integer' })).not.toThrow();
  });
  it('rejects recursive and remote refs', () => {
    expect(() =>
      parseSchema({ $defs: { n: { type: 'array', items: { $ref: '#/$defs/n' } } }, $ref: '#/$defs/n' }),
    ).toThrow(/recursive/);
    expect(() => parseSchema({ $ref: 'https://example.com/s.json' })).toThrow(/local/);
    expect(() => parseSchema({ $ref: '#/$defs/missing' })).toThrow(/unresolvable/);
  });
  it('validates keyword values and reports a pointer', () => {
    expect(() => parseSchema({ properties: { a: { minLength: -1 } } })).toThrow(/at \/properties\/a/);
    expect(() => parseSchema({ pattern: '(' })).toThrow(/invalid regular expression/);
    expect(() => parseSchema({ type: 'date' })).toThrow(/unknown type/);
  });
  it('normalizes {} to the any-schema', () => {
    expect(parseSchema({}).kind).toBe('any');
    expect(parseSchema({ description: 'anything' }).kind).toBe('any');
  });
  it('guards against deeply nested documents', () => {
    let s: unknown = { type: 'string' };
    for (let i = 0; i < 100; i++) s = { type: 'array', items: s };
    expect(() => parseSchema(s)).toThrow(/too deeply/);
  });
});

describe('validator', () => {
  const node = parseSchema({
    type: 'object',
    properties: {
      id: { type: 'string', format: 'uuid' },
      qty: { type: 'integer', minimum: 1 },
      tags: { type: 'array', items: { type: 'string' }, uniqueItems: true },
    },
    required: ['id', 'qty'],
    additionalProperties: false,
  });
  it('accepts valid payloads', () => {
    expect(validate(node, { id: '3b241101-e2bb-4255-8caf-4136c566a962', qty: 2, tags: ['a', 'b'] })).toEqual([]);
  });
  it('reports every error with a pointer', () => {
    const errors = validate(node, { id: 'nope', qty: 0, tags: ['a', 'a'], extra: 1 });
    expect(errors.map((e) => e.path).sort()).toEqual(['/extra', '/id', '/qty', '/tags']);
  });
  it('counts string length in code points', () => {
    expect(isValid(parseSchema({ type: 'string', maxLength: 1 }), '😀')).toBe(true);
  });
  it('oneOf requires exactly one match', () => {
    const n = parseSchema({ oneOf: [{ type: 'integer' }, { type: 'number' }] });
    expect(isValid(n, 1.5)).toBe(true);
    expect(isValid(n, 1)).toBe(false);
  });
});

describe('regex generator', () => {
  const rng = seededRng(7);
  it.each(['^[A-Z]{3}-\\d{4}$', '^(foo|bar)+baz?$', '^[a-z0-9._-]+@[a-z]+\\.(com|org)$', 'abc', '^[^x]{2,5}$'])(
    'generates strings matching %s',
    (pattern) => {
      for (let i = 0; i < 50; i++) {
        const s = generateMatching(pattern, rng);
        expect(s).not.toBeNull();
        expect(new RegExp(pattern, 'u').test(s!)).toBe(true);
      }
    },
  );
  it('returns null for unsupported constructs', () => {
    expect(generateMatching('^(?=a)a$', rng)).toBeNull();
    expect(generateMatching('(a)\\1', rng)).toBeNull();
  });
});

describe('value generator', () => {
  it('only ever returns valid values', () => {
    const rng = seededRng(42);
    const node = parseSchema({
      type: 'object',
      properties: {
        sku: { type: 'string', pattern: '^[A-Z]{2}\\d{3}$' },
        price: { type: 'number', exclusiveMinimum: 0, maximum: 500, multipleOf: 0.01 },
        status: { enum: ['new', 'sold'] },
        when: { type: 'string', format: 'date-time' },
        lines: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'integer', minimum: -5, maximum: 5 } },
      },
      required: ['sku', 'price', 'lines'],
    });
    let produced = 0;
    for (let i = 0; i < 300; i++) {
      const v = generate(node, rng);
      if (v === undefined) continue;
      produced++;
      expect(validate(node, v)).toEqual([]);
    }
    expect(produced).toBeGreaterThan(250);
  });
});

describe('diff', () => {
  it('reports pointer-level changes and ignores reordering of scalar arrays', () => {
    const a = { type: 'object', required: ['a', 'b'], properties: { a: { type: 'string' } } };
    const b = { type: 'object', required: ['b', 'a', 'c'], properties: { a: { type: 'integer' }, c: {} } };
    expect(diffSchemas(a, b)).toEqual([
      { op: 'changed', path: '/properties/a/type', before: 'string', after: 'integer' },
      { op: 'added', path: '/properties/c', after: {} },
      { op: 'added', path: '/required/-', after: 'c' },
    ]);
  });
});
