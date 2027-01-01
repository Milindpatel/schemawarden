import { deepEqual, jsonTypeOf, pointer, type JsonValue, type SchemaNode, type TypedNode } from './model.js';

export interface ValidationError {
  path: string;
  message: string;
}

const FORMAT_CHECKS: Record<string, (s: string) => boolean> = {
  'date-time': (s) =>
    /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/.test(s) && !Number.isNaN(Date.parse(s)),
  date: (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)),
  email: (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s),
  uuid: (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s),
  uri: (s) => /^[a-z][a-z0-9+.-]*:[^\s]*$/i.test(s),
};

export const KNOWN_FORMATS = Object.keys(FORMAT_CHECKS);

const regexCache = new Map<string, RegExp>();
function regex(pattern: string): RegExp {
  let re = regexCache.get(pattern);
  if (!re) {
    re = new RegExp(pattern, 'u');
    regexCache.set(pattern, re);
  }
  return re;
}

/** String length in Unicode code points, as JSON Schema specifies. */
export function codePointLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

function isMultiple(value: number, m: number): boolean {
  const q = value / m;
  return Math.abs(q - Math.round(q)) < 1e-9;
}

export function validate(node: SchemaNode, value: JsonValue, path = ''): ValidationError[] {
  const errors: ValidationError[] = [];
  check(node, value, path, errors);
  return errors;
}

export function isValid(node: SchemaNode, value: JsonValue): boolean {
  return validate(node, value).length === 0;
}

function check(node: SchemaNode, value: JsonValue, path: string, errors: ValidationError[]): void {
  switch (node.kind) {
    case 'any':
      return;
    case 'never':
      errors.push({ path, message: 'no value is allowed here' });
      return;
    case 'union': {
      const matches = node.options.filter((o) => validate(o, value, path).length === 0).length;
      if (node.exclusive ? matches !== 1 : matches === 0) {
        errors.push({
          path,
          message: node.exclusive
            ? `value must match exactly one oneOf branch (matched ${matches})`
            : 'value does not match any anyOf branch',
        });
      }
      return;
    }
    case 'typed':
      checkTyped(node, value, path, errors);
  }
}

function checkTyped(node: TypedNode, value: JsonValue, path: string, errors: ValidationError[]): void {
  const t = jsonTypeOf(value);
  const typeOk = node.types.has(t) || (t === 'integer' && node.types.has('number'));
  if (!typeOk) {
    errors.push({ path, message: `expected ${[...node.types].join(' | ')}, got ${t}` });
    return;
  }
  if (node.enumValues && !node.enumValues.some((e) => deepEqual(e, value))) {
    errors.push({ path, message: `value is not one of ${JSON.stringify(node.enumValues)}` });
  }

  if (typeof value === 'string') {
    const s = node.string;
    const len = codePointLength(value);
    if (len < s.minLength) errors.push({ path, message: `string shorter than ${s.minLength}` });
    if (len > s.maxLength) errors.push({ path, message: `string longer than ${s.maxLength}` });
    if (s.pattern !== undefined && !regex(s.pattern).test(value)) {
      errors.push({ path, message: `string does not match pattern ${s.pattern}` });
    }
    if (s.format !== undefined) {
      const fn = FORMAT_CHECKS[s.format];
      if (fn && !fn(value)) errors.push({ path, message: `string is not a valid ${s.format}` });
    }
  } else if (typeof value === 'number') {
    const n = node.number;
    if (n.lower) {
      const ok = n.lower.exclusive ? value > n.lower.value : value >= n.lower.value;
      if (!ok) errors.push({ path, message: `must be ${n.lower.exclusive ? '>' : '>='} ${n.lower.value}` });
    }
    if (n.upper) {
      const ok = n.upper.exclusive ? value < n.upper.value : value <= n.upper.value;
      if (!ok) errors.push({ path, message: `must be ${n.upper.exclusive ? '<' : '<='} ${n.upper.value}` });
    }
    if (n.multipleOf !== undefined && !isMultiple(value, n.multipleOf)) {
      errors.push({ path, message: `must be a multiple of ${n.multipleOf}` });
    }
  } else if (Array.isArray(value)) {
    const a = node.array;
    if (value.length < a.minItems) errors.push({ path, message: `array has fewer than ${a.minItems} items` });
    if (value.length > a.maxItems) errors.push({ path, message: `array has more than ${a.maxItems} items` });
    if (a.uniqueItems) {
      for (let i = 0; i < value.length; i++) {
        for (let j = i + 1; j < value.length; j++) {
          if (deepEqual(value[i]!, value[j]!)) {
            errors.push({ path, message: `items ${i} and ${j} are equal` });
            i = value.length;
            break;
          }
        }
      }
    }
    value.forEach((item, i) => check(a.items, item, pointer(path, i), errors));
  } else if (value !== null && typeof value === 'object') {
    const o = node.object;
    const keys = Object.keys(value);
    if (keys.length < o.minProperties) errors.push({ path, message: `fewer than ${o.minProperties} properties` });
    if (keys.length > o.maxProperties) errors.push({ path, message: `more than ${o.maxProperties} properties` });
    for (const r of o.required) {
      if (!Object.hasOwn(value, r)) errors.push({ path, message: `missing required property "${r}"` });
    }
    for (const k of keys) {
      const sub = o.properties.get(k) ?? o.additional;
      if (!o.properties.has(k) && sub.kind === 'never') {
        errors.push({ path: pointer(path, k), message: `property "${k}" is not allowed` });
      } else {
        check(sub, value[k]!, pointer(path, k), errors);
      }
    }
  }
}
