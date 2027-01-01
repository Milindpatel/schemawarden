/**
 * Normalized schema model.
 *
 * Raw JSON Schema documents are parsed into a small, explicit node graph that
 * the compatibility checker, validator and value generator all share. Parsing
 * is strict: keywords that affect which values are accepted but are not
 * modelled here are rejected instead of being silently ignored, because a
 * checker that ignores an assertion can call an incompatible change "safe".
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export const JSON_TYPES = ['null', 'boolean', 'integer', 'number', 'string', 'array', 'object'] as const;
export type JsonType = (typeof JSON_TYPES)[number];

export interface StringConstraints {
  minLength: number;
  maxLength: number; // Infinity when unbounded
  pattern?: string;
  format?: string;
}

export interface Bound {
  value: number;
  exclusive: boolean;
}

export interface NumberConstraints {
  lower?: Bound;
  upper?: Bound;
  multipleOf?: number;
}

export interface ArrayConstraints {
  items: SchemaNode;
  minItems: number;
  maxItems: number;
  uniqueItems: boolean;
}

export interface ObjectConstraints {
  properties: Map<string, SchemaNode>;
  required: Set<string>;
  additional: SchemaNode;
  minProperties: number;
  maxProperties: number;
}

export interface AnyNode {
  kind: 'any';
}
export interface NeverNode {
  kind: 'never';
}
export interface TypedNode {
  kind: 'typed';
  types: Set<JsonType>;
  enumValues?: JsonValue[];
  string: StringConstraints;
  number: NumberConstraints;
  array: ArrayConstraints;
  object: ObjectConstraints;
}
export interface UnionNode {
  kind: 'union';
  /** true for oneOf (exactly one branch may match), false for anyOf */
  exclusive: boolean;
  options: SchemaNode[];
}

export type SchemaNode = AnyNode | NeverNode | TypedNode | UnionNode;

export const ANY: AnyNode = { kind: 'any' };
export const NEVER: NeverNode = { kind: 'never' };

export class SchemaParseError extends Error {
  constructor(
    message: string,
    public readonly path: string,
  ) {
    super(`${message} at ${path || '#'}`);
    this.name = 'SchemaParseError';
  }
}

/** Keywords that carry no validation semantics and can be ignored safely. */
const ANNOTATIONS = new Set([
  '$schema',
  '$id',
  '$comment',
  '$defs',
  'definitions',
  'title',
  'description',
  'default',
  'examples',
  'deprecated',
  'readOnly',
  'writeOnly',
  'contentMediaType',
  'contentEncoding',
]);

const SUPPORTED = new Set([
  'type',
  'enum',
  'const',
  '$ref',
  'anyOf',
  'oneOf',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'items',
  'minItems',
  'maxItems',
  'uniqueItems',
  'properties',
  'required',
  'additionalProperties',
  'minProperties',
  'maxProperties',
]);

export const SUPPORTED_KEYWORDS = [...SUPPORTED].sort();

type Raw = JsonValue | boolean;

function isObject(v: unknown): v is Record<string, JsonValue> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function escapePointer(s: string): string {
  return s.replace(/~/g, '~0').replace(/\//g, '~1');
}

function unescapePointer(s: string): string {
  return s.replace(/~1/g, '/').replace(/~0/g, '~');
}

function nonNegInt(v: JsonValue, path: string, kw: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
    throw new SchemaParseError(`"${kw}" must be a non-negative integer`, path);
  }
  return v;
}

function finiteNumber(v: JsonValue, path: string, kw: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new SchemaParseError(`"${kw}" must be a number`, path);
  }
  return v;
}

export interface ParseOptions {
  /** Maximum nesting depth, protects the server from hostile documents. */
  maxDepth?: number;
}

/**
 * Parse a JSON Schema (draft 2020-12 subset) into a normalized node graph.
 * Local `$ref`s (`#/...`) are resolved; recursive references are rejected,
 * since compatibility of recursive types needs co-inductive reasoning that
 * this engine intentionally does not attempt.
 */
export function parseSchema(doc: unknown, options: ParseOptions = {}): SchemaNode {
  const maxDepth = options.maxDepth ?? 64;
  const root = doc as Raw;
  const resolving = new Set<string>();

  function resolveRef(ref: string, path: string): Raw {
    if (!ref.startsWith('#')) {
      throw new SchemaParseError(`only local $ref values are supported, got "${ref}"`, path);
    }
    const parts = ref
      .slice(1)
      .split('/')
      .filter((p) => p.length > 0)
      .map(unescapePointer);
    let cur: unknown = root;
    for (const part of parts) {
      if (Array.isArray(cur)) cur = cur[Number(part)];
      else if (isObject(cur)) cur = cur[part];
      else cur = undefined;
      if (cur === undefined) {
        throw new SchemaParseError(`unresolvable $ref "${ref}"`, path);
      }
    }
    return cur as Raw;
  }

  function parse(raw: Raw, path: string, depth: number): SchemaNode {
    if (depth > maxDepth) throw new SchemaParseError('schema is nested too deeply', path);
    if (raw === true) return ANY;
    if (raw === false) return NEVER;
    if (!isObject(raw)) throw new SchemaParseError('schema must be an object or boolean', path);

    for (const key of Object.keys(raw)) {
      if (!SUPPORTED.has(key) && !ANNOTATIONS.has(key)) {
        throw new SchemaParseError(`unsupported keyword "${key}"`, path);
      }
    }

    if (raw.$ref !== undefined) {
      if (typeof raw.$ref !== 'string') throw new SchemaParseError('"$ref" must be a string', path);
      const siblings = Object.keys(raw).filter((k) => k !== '$ref' && !ANNOTATIONS.has(k));
      if (siblings.length > 0) {
        throw new SchemaParseError(`"$ref" with sibling assertions (${siblings.join(', ')}) is not supported`, path);
      }
      const ref = raw.$ref;
      if (resolving.has(ref)) throw new SchemaParseError(`recursive $ref "${ref}"`, path);
      resolving.add(ref);
      try {
        return parse(resolveRef(ref, path), `${path}/$ref`, depth + 1);
      } finally {
        resolving.delete(ref);
      }
    }

    const combinator = raw.anyOf !== undefined ? 'anyOf' : raw.oneOf !== undefined ? 'oneOf' : null;
    if (raw.anyOf !== undefined && raw.oneOf !== undefined) {
      throw new SchemaParseError('"anyOf" and "oneOf" in the same schema are not supported', path);
    }
    if (combinator) {
      const list = raw[combinator];
      if (!Array.isArray(list) || list.length === 0) {
        throw new SchemaParseError(`"${combinator}" must be a non-empty array`, path);
      }
      const siblings = Object.keys(raw).filter((k) => k !== combinator && !ANNOTATIONS.has(k));
      if (siblings.length > 0) {
        throw new SchemaParseError(
          `"${combinator}" with sibling assertions (${siblings.join(', ')}) is not supported; move them into each branch`,
          path,
        );
      }
      const options = list.map((s, i) => parse(s as Raw, `${path}/${combinator}/${i}`, depth + 1));
      if (options.length === 1) return options[0]!;
      return { kind: 'union', exclusive: combinator === 'oneOf', options };
    }

    let types: Set<JsonType>;
    if (raw.type === undefined) {
      types = new Set(JSON_TYPES.filter((t) => t !== 'integer'));
    } else {
      const list = Array.isArray(raw.type) ? raw.type : [raw.type];
      if (list.length === 0) throw new SchemaParseError('"type" must not be empty', path);
      types = new Set();
      for (const t of list) {
        if (typeof t !== 'string' || !(JSON_TYPES as readonly string[]).includes(t)) {
          throw new SchemaParseError(`unknown type "${String(t)}"`, path);
        }
        types.add(t as JsonType);
      }
      // "number" already admits every integer
      if (types.has('number')) types.delete('integer');
    }

    let enumValues: JsonValue[] | undefined;
    if (raw.const !== undefined) enumValues = [raw.const];
    if (raw.enum !== undefined) {
      if (!Array.isArray(raw.enum) || raw.enum.length === 0) {
        throw new SchemaParseError('"enum" must be a non-empty array', path);
      }
      if (enumValues) {
        // const and enum together: intersection
        const c = enumValues[0];
        enumValues = raw.enum.some((v) => deepEqual(v, c!)) ? [c!] : [];
      } else {
        enumValues = [...raw.enum];
      }
    }

    // string
    const str: StringConstraints = { minLength: 0, maxLength: Infinity };
    if (raw.minLength !== undefined) str.minLength = nonNegInt(raw.minLength, path, 'minLength');
    if (raw.maxLength !== undefined) str.maxLength = nonNegInt(raw.maxLength, path, 'maxLength');
    if (raw.pattern !== undefined) {
      if (typeof raw.pattern !== 'string') throw new SchemaParseError('"pattern" must be a string', path);
      try {
        new RegExp(raw.pattern, 'u');
      } catch {
        throw new SchemaParseError(`invalid regular expression "${raw.pattern}"`, path);
      }
      str.pattern = raw.pattern;
    }
    if (raw.format !== undefined) {
      if (typeof raw.format !== 'string') throw new SchemaParseError('"format" must be a string', path);
      str.format = raw.format;
    }

    // number
    const num: NumberConstraints = {};
    if (raw.minimum !== undefined) {
      num.lower = { value: finiteNumber(raw.minimum, path, 'minimum'), exclusive: false };
    }
    if (raw.exclusiveMinimum !== undefined) {
      const v = finiteNumber(raw.exclusiveMinimum, path, 'exclusiveMinimum');
      if (!num.lower || v >= num.lower.value) num.lower = { value: v, exclusive: true };
    }
    if (raw.maximum !== undefined) {
      num.upper = { value: finiteNumber(raw.maximum, path, 'maximum'), exclusive: false };
    }
    if (raw.exclusiveMaximum !== undefined) {
      const v = finiteNumber(raw.exclusiveMaximum, path, 'exclusiveMaximum');
      if (!num.upper || v <= num.upper.value) num.upper = { value: v, exclusive: true };
    }
    if (raw.multipleOf !== undefined) {
      const m = finiteNumber(raw.multipleOf, path, 'multipleOf');
      if (m <= 0) throw new SchemaParseError('"multipleOf" must be greater than 0', path);
      num.multipleOf = m;
    }

    // array
    let items: SchemaNode = ANY;
    if (raw.items !== undefined) {
      if (Array.isArray(raw.items)) {
        throw new SchemaParseError('tuple-form "items" is not supported (use prefixItems-free lists)', path);
      }
      items = parse(raw.items as Raw, `${path}/items`, depth + 1);
    }
    const arr: ArrayConstraints = { items, minItems: 0, maxItems: Infinity, uniqueItems: false };
    if (raw.minItems !== undefined) arr.minItems = nonNegInt(raw.minItems, path, 'minItems');
    if (raw.maxItems !== undefined) arr.maxItems = nonNegInt(raw.maxItems, path, 'maxItems');
    if (raw.uniqueItems !== undefined) {
      if (typeof raw.uniqueItems !== 'boolean') throw new SchemaParseError('"uniqueItems" must be a boolean', path);
      arr.uniqueItems = raw.uniqueItems;
    }

    // object
    const properties = new Map<string, SchemaNode>();
    if (raw.properties !== undefined) {
      if (!isObject(raw.properties)) throw new SchemaParseError('"properties" must be an object', path);
      for (const [name, sub] of Object.entries(raw.properties)) {
        properties.set(name, parse(sub as Raw, `${path}/properties/${escapePointer(name)}`, depth + 1));
      }
    }
    const required = new Set<string>();
    if (raw.required !== undefined) {
      if (!Array.isArray(raw.required) || raw.required.some((r) => typeof r !== 'string')) {
        throw new SchemaParseError('"required" must be an array of strings', path);
      }
      for (const r of raw.required as string[]) required.add(r);
    }
    let additional: SchemaNode = ANY;
    if (raw.additionalProperties !== undefined) {
      additional = parse(raw.additionalProperties as Raw, `${path}/additionalProperties`, depth + 1);
    }
    const obj: ObjectConstraints = { properties, required, additional, minProperties: 0, maxProperties: Infinity };
    if (raw.minProperties !== undefined) obj.minProperties = nonNegInt(raw.minProperties, path, 'minProperties');
    if (raw.maxProperties !== undefined) obj.maxProperties = nonNegInt(raw.maxProperties, path, 'maxProperties');

    const node: TypedNode = { kind: 'typed', types, enumValues, string: str, number: num, array: arr, object: obj };
    return isUnconstrained(node) ? ANY : node;
  }

  return parse(root, '', 0);
}

/** `{}` and friends: a typed node that accepts every JSON value is `true`. */
function isUnconstrained(n: TypedNode): boolean {
  const allTypes = n.types.size === JSON_TYPES.length - 1 && !n.types.has('integer');
  return (
    allTypes &&
    n.enumValues === undefined &&
    n.string.minLength === 0 &&
    n.string.maxLength === Infinity &&
    n.string.pattern === undefined &&
    n.string.format === undefined &&
    n.number.lower === undefined &&
    n.number.upper === undefined &&
    n.number.multipleOf === undefined &&
    n.array.items.kind === 'any' &&
    n.array.minItems === 0 &&
    n.array.maxItems === Infinity &&
    !n.array.uniqueItems &&
    n.object.properties.size === 0 &&
    n.object.required.size === 0 &&
    n.object.additional.kind === 'any' &&
    n.object.minProperties === 0 &&
    n.object.maxProperties === Infinity
  );
}

export function deepEqual(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]!));
  }
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k]!, b[k]!));
  }
  return false;
}

export function jsonTypeOf(v: JsonValue): JsonType {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v as JsonType;
}

export function pointer(base: string, ...parts: (string | number)[]): string {
  return parts.reduce<string>((acc, p) => `${acc}/${escapePointer(String(p))}`, base);
}
