import { describe, expect, it } from 'vitest';
import { accepts, evaluate, findWitness, isValid, parseSchema, type IssueCode } from '../../src/schema/index.js';

const p = (s: unknown) => parseSchema(s);

function codes(writer: unknown, reader: unknown): IssueCode[] {
  return accepts(p(writer), p(reader)).map((i) => i.code);
}

const closed = (props: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties: props,
  required,
  additionalProperties: false,
});
const open = (props: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties: props,
  required,
});

describe('type rules', () => {
  it('widening integer -> number is safe, narrowing is not', () => {
    expect(codes({ type: 'integer' }, { type: 'number' })).toEqual([]);
    expect(codes({ type: 'number' }, { type: 'integer' })).toEqual(['TYPE_NARROWED']);
  });
  it('adding a type to a union of types is safe for readers', () => {
    expect(codes({ type: 'string' }, { type: ['string', 'null'] })).toEqual([]);
    expect(codes({ type: ['string', 'null'] }, { type: 'string' })).toEqual(['TYPE_NARROWED']);
  });
  it('true/false and {} schemas', () => {
    expect(codes(true, {})).toEqual([]);
    expect(codes({}, { type: 'string' })).toEqual(['SCHEMA_RESTRICTED']);
    expect(codes({ type: 'string' }, false)).toEqual(['VALUE_NOT_ALLOWED']);
    expect(codes(false, { type: 'string' })).toEqual([]);
  });
  it('null/boolean domains are checked exactly', () => {
    expect(codes({ type: 'boolean' }, { enum: [true, false] })).toEqual([]);
    expect(codes({ type: 'boolean' }, { const: true })).toEqual(['TYPE_NARROWED']);
  });
});

describe('enums', () => {
  it('removing an enum value breaks backward compat for readers', () => {
    expect(codes({ enum: ['a', 'b'] }, { enum: ['a'] })).toEqual(['ENUM_VALUE_REJECTED']);
    expect(codes({ enum: ['a'] }, { enum: ['a', 'b'] })).toEqual([]);
  });
  it('enum values are checked against arbitrary reader constraints', () => {
    expect(codes({ enum: ['ab', 'abc'] }, { type: 'string', maxLength: 3 })).toEqual([]);
    expect(codes({ enum: [1, 2.5] }, { type: 'integer' })).toEqual(['ENUM_VALUE_REJECTED']);
  });
  it('introducing an enum on an open string is a break', () => {
    expect(codes({ type: 'string' }, { type: 'string', enum: ['x'] })).toEqual(['ENUM_ADDED']);
  });
});

describe('strings and numbers', () => {
  it('length bounds', () => {
    expect(codes({ type: 'string', maxLength: 10 }, { type: 'string', maxLength: 20 })).toEqual([]);
    expect(codes({ type: 'string' }, { type: 'string', maxLength: 20 })).toEqual(['MAX_LENGTH_DECREASED']);
    expect(codes({ type: 'string', minLength: 1 }, { type: 'string', minLength: 2 })).toEqual(['MIN_LENGTH_INCREASED']);
  });
  it('patterns must be identical to be considered compatible', () => {
    expect(codes({ type: 'string', pattern: '^a' }, { type: 'string', pattern: '^a' })).toEqual([]);
    expect(codes({ type: 'string', pattern: '^a' }, { type: 'string' })).toEqual([]);
    expect(codes({ type: 'string' }, { type: 'string', pattern: '^a' })).toEqual(['PATTERN_CHANGED']);
  });
  it('numeric ranges honour exclusivity', () => {
    expect(codes({ type: 'number', minimum: 0 }, { type: 'number', minimum: 0 })).toEqual([]);
    expect(codes({ type: 'number', minimum: 0 }, { type: 'number', exclusiveMinimum: 0 })).toEqual(['RANGE_NARROWED']);
    expect(codes({ type: 'number', exclusiveMinimum: 0 }, { type: 'number', minimum: 0 })).toEqual([]);
    expect(codes({ type: 'number', maximum: 10 }, { type: 'number', maximum: 9 })).toEqual(['RANGE_NARROWED']);
  });
  it('integer writers get exact integer bound reasoning', () => {
    // integers > 0 are exactly the integers >= 1
    expect(codes({ type: 'integer', exclusiveMinimum: 0 }, { type: 'integer', minimum: 1 })).toEqual([]);
    expect(codes({ type: 'integer', maximum: 9.5 }, { type: 'number', exclusiveMaximum: 10 })).toEqual([]);
  });
  it('multipleOf', () => {
    expect(codes({ type: 'integer', multipleOf: 4 }, { type: 'integer', multipleOf: 2 })).toEqual([]);
    expect(codes({ type: 'integer', multipleOf: 2 }, { type: 'integer', multipleOf: 4 })).toEqual([
      'MULTIPLE_OF_CHANGED',
    ]);
    expect(codes({ type: 'integer' }, { type: 'number', multipleOf: 0.5 })).toEqual([]);
    expect(codes({ type: 'number' }, { type: 'number', multipleOf: 0.5 })).toEqual(['MULTIPLE_OF_CHANGED']);
  });
});

describe('objects: the open/closed content model matrix', () => {
  const v1 = { id: { type: 'string' } };
  const v2 = { id: { type: 'string' }, email: { type: 'string' } };

  it('closed: adding an optional field is backward compatible', () => {
    // backward: writer=old, reader=new
    expect(codes(closed(v1, ['id']), closed(v2, ['id']))).toEqual([]);
  });
  it('closed: adding an optional field is NOT forward compatible', () => {
    expect(codes(closed(v2, ['id']), closed(v1, ['id']))).toEqual(['PROPERTY_NOT_ALLOWED']);
  });
  it('open: adding an optional field is NOT backward compatible (old writers may send any "email")', () => {
    expect(codes(open(v1, ['id']), open(v2, ['id']))).toEqual(['OPEN_CONTENT_CONSTRAINED']);
  });
  it('open: removing a field is backward compatible', () => {
    expect(codes(open(v2, ['id']), open(v1, ['id']))).toEqual([]);
  });
  it('adding a required field is a break in both models', () => {
    expect(codes(closed(v1, ['id']), closed(v2, ['id', 'email']))).toContain('REQUIRED_ADDED');
    expect(codes(open(v1, ['id']), open(v2, ['id', 'email']))).toContain('REQUIRED_ADDED');
  });
  it('typed additionalProperties let an open writer evolve safely', () => {
    const w = { type: 'object', properties: v1, additionalProperties: { type: 'string' } };
    const r = { type: 'object', properties: v2, additionalProperties: { type: 'string' } };
    expect(codes(w, r)).toEqual([]);
  });
  it('closing an open object is a break', () => {
    expect(codes(open(v1), closed(v1))).toEqual(['PROPERTY_NOT_ALLOWED']);
  });
  it('nested changes are reported with a JSON pointer', () => {
    const w = closed({ address: closed({ zip: { type: 'string' } }) });
    const r = closed({ address: closed({ zip: { type: 'integer' } }) });
    const issues = accepts(p(w), p(r));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: 'TYPE_NARROWED', path: '/properties/address/properties/zip' });
  });
});

describe('arrays', () => {
  it('items and bounds', () => {
    expect(codes({ type: 'array', items: { type: 'integer' } }, { type: 'array', items: { type: 'number' } })).toEqual(
      [],
    );
    expect(codes({ type: 'array' }, { type: 'array', maxItems: 3 })).toEqual(['MAX_ITEMS_DECREASED']);
    expect(codes({ type: 'array', maxItems: 1 }, { type: 'array', maxItems: 1, uniqueItems: true })).toEqual([]);
    expect(codes({ type: 'array' }, { type: 'array', uniqueItems: true })).toEqual(['UNIQUE_ITEMS_ADDED']);
  });
});

describe('unions', () => {
  it('writer union: every branch must be accepted', () => {
    expect(codes({ anyOf: [{ type: 'string' }, { type: 'integer' }] }, { type: ['string', 'number'] })).toEqual([]);
    expect(codes({ anyOf: [{ type: 'string' }, { type: 'integer' }] }, { type: 'string' })).toEqual(['TYPE_NARROWED']);
  });
  it('reader anyOf: some branch must accept the writer', () => {
    expect(codes({ type: 'string' }, { anyOf: [{ type: 'integer' }, { type: 'string' }] })).toEqual([]);
    expect(codes({ type: 'boolean', const: true }, { anyOf: [{ type: 'integer' }, { type: 'string' }] })).toEqual([
      'ENUM_VALUE_REJECTED',
    ]);
  });
  it('reader oneOf with a const discriminator is provably exclusive', () => {
    const card = closed({ kind: { const: 'card' }, last4: { type: 'string' } }, ['kind']);
    const bank = closed({ kind: { const: 'bank' }, iban: { type: 'string' } }, ['kind']);
    expect(codes(card, { oneOf: [card, bank] })).toEqual([]);
  });
  it('reader oneOf with overlapping branches is flagged', () => {
    expect(codes({ type: 'integer' }, { oneOf: [{ type: 'integer' }, { type: 'number' }] })).toEqual([
      'ONEOF_AMBIGUOUS',
    ]);
  });
  it('$ref is resolved before comparison', () => {
    const w = { $defs: { id: { type: 'string' } }, type: 'object', properties: { id: { $ref: '#/$defs/id' } } };
    const r = { type: 'object', properties: { id: { type: ['string', 'null'] } } };
    expect(codes(w, r)).toEqual([]);
  });
});

describe('witness search', () => {
  it('finds a concrete payload for an open-content break', () => {
    const w = p(open({ id: { type: 'string' } }, ['id']));
    const r = p(open({ id: { type: 'string' }, email: { type: 'string' } }, ['id']));
    const witness = findWitness(w, r);
    expect(witness).toBeDefined();
    expect(isValid(w, witness!)).toBe(true);
    expect(isValid(r, witness!)).toBe(false);
    expect(witness).toHaveProperty('email');
    // shrunk to the minimum: just the required id plus the offending key
    expect(Object.keys(witness as object).sort()).toEqual(['email', 'id']);
  });
  it('shrinks nested witnesses to the smallest failing payload', () => {
    const w = p(
      closed({ lines: { type: 'array', items: closed({ qty: { type: 'integer' }, sku: { type: 'string' } }) } }),
    );
    const r = p(
      closed({
        lines: { type: 'array', items: closed({ qty: { type: 'integer', maximum: 10 }, sku: { type: 'string' } }) },
      }),
    );
    const witness = findWitness(w, r) as { lines: { qty: number }[] };
    expect(witness.lines).toHaveLength(1);
    expect(Object.keys(witness.lines[0]!)).toEqual(['qty']);
    expect(witness.lines[0]!.qty).toBeGreaterThan(10);
  });
  it('finds a boundary value for a narrowed range', () => {
    const w = p({ type: 'integer', minimum: 0, maximum: 100 });
    const r = p({ type: 'integer', minimum: 0, maximum: 99 });
    expect(findWitness(w, r)).toBe(100);
  });
});

describe('evaluate (modes)', () => {
  const v1 = p(closed({ id: { type: 'string' } }, ['id']));
  const v2 = p(closed({ id: { type: 'string' }, name: { type: 'string' } }, ['id']));
  const v3 = p(closed({ id: { type: 'string' }, name: { type: 'string' } }, ['id', 'name']));

  it('NONE and first versions always pass', () => {
    expect(evaluate('NONE', v3, [{ version: 1, node: v1 }]).compatible).toBe(true);
    expect(evaluate('FULL', v1, []).compatible).toBe(true);
  });
  it('BACKWARD checks only the latest; FORWARD flips direction', () => {
    expect(evaluate('BACKWARD', v2, [{ version: 1, node: v1 }]).compatible).toBe(true);
    const fwd = evaluate('FORWARD', v2, [{ version: 1, node: v1 }]);
    expect(fwd.compatible).toBe(false);
    expect(fwd.results[0]).toMatchObject({ direction: 'forward', againstVersion: 1 });
    expect(fwd.results[0]!.witness).toMatchObject({ name: expect.any(String) });
  });
  it('transitive modes check the whole history', () => {
    // v1 -> v2 -> v1-like (drops "name" again): backward vs latest fails, so use a chain that only transitive catches
    const a = p({ type: 'integer', minimum: 0, maximum: 100 });
    const b = p({ type: 'integer', minimum: 0, maximum: 50 });
    const c = p({ type: 'integer', minimum: 0, maximum: 60 });
    // FORWARD: old readers must accept new data. c (<=60) vs b (<=50) fails; so use reverse chain for BACKWARD
    const priors = [
      { version: 1, node: b },
      { version: 2, node: c },
    ];
    // BACKWARD: new reader `a` accepts c and b
    expect(evaluate('BACKWARD_TRANSITIVE', a, priors).compatible).toBe(true);
    // new reader c2 (<=55) accepts b (<=50) but not c (<=60)
    const c2 = p({ type: 'integer', minimum: 0, maximum: 55 });
    const priors2 = [
      { version: 1, node: c },
      { version: 2, node: b },
    ];
    expect(evaluate('BACKWARD', c2, priors2).compatible).toBe(true);
    const t = evaluate('BACKWARD_TRANSITIVE', c2, priors2);
    expect(t.compatible).toBe(false);
    expect(t.results.find((r) => r.issues.length)!.againstVersion).toBe(1);
  });
});
