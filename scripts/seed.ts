/**
 * Seed a running registry with a realistic evolution history.
 *   SCHEMAWARDEN_URL=http://localhost:8081 npm run seed
 */
const base = (process.env.SCHEMAWARDEN_URL ?? 'http://localhost:8081').replace(/\/$/, '');
const key = process.env.SCHEMAWARDEN_API_KEY;

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const money = { type: 'integer', minimum: 0, description: 'amount in minor units' };
const order = (extra: Record<string, unknown>, required: string[] = []) => ({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'OrderPlaced',
  type: 'object',
  additionalProperties: false,
  required: ['orderId', 'customerId', 'total', ...required],
  properties: {
    orderId: { type: 'string', format: 'uuid' },
    customerId: { type: 'string', minLength: 1 },
    total: money,
    ...extra,
  },
});

const card = {
  type: 'object',
  additionalProperties: false,
  required: ['method', 'last4'],
  properties: { method: { const: 'card' }, last4: { type: 'string', pattern: '^\\d{4}$' } },
};
const bank = {
  type: 'object',
  additionalProperties: false,
  required: ['method', 'iban'],
  properties: { method: { const: 'bank' }, iban: { type: 'string', maxLength: 34 } },
};
const wallet = {
  type: 'object',
  additionalProperties: false,
  required: ['method', 'provider'],
  properties: { method: { const: 'wallet' }, provider: { enum: ['apple', 'google'] } },
};

const steps: [string, unknown, string?][] = [
  ['orders.placed-value', order({})],
  ['orders.placed-value', order({ currency: { enum: ['CAD', 'USD'] } })],
  [
    'orders.placed-value',
    order({ currency: { enum: ['CAD', 'USD', 'EUR'] }, note: { type: 'string', maxLength: 500 } }),
  ],
  // breaking: makes an optional field required; the registry refuses it
  ['orders.placed-value', order({ currency: { enum: ['CAD', 'USD', 'EUR'] } }, ['currency']), 'expected rejection'],
  [
    'orders.placed-value',
    order({
      currency: { enum: ['CAD', 'USD', 'EUR'] },
      note: { type: 'string', maxLength: 500 },
      lines: {
        type: 'array',
        items: { type: 'object', properties: { sku: { type: 'string' }, qty: { type: 'integer', minimum: 1 } } },
      },
    }),
  ],
  [
    'payments.captured-value',
    {
      type: 'object',
      additionalProperties: false,
      required: ['paymentId', 'instrument'],
      properties: { paymentId: { type: 'string' }, instrument: { oneOf: [card, bank] } },
    },
  ],
  [
    'payments.captured-value',
    {
      type: 'object',
      additionalProperties: false,
      required: ['paymentId', 'instrument'],
      properties: { paymentId: { type: 'string' }, instrument: { oneOf: [card, bank, wallet] } },
    },
  ],
  [
    'users.profile-value',
    { type: 'object', required: ['id'], properties: { id: { type: 'string' }, displayName: { type: 'string' } } },
  ],
];

await call('PUT', '/config/payments.captured-value', { compatibility: 'BACKWARD_TRANSITIVE' });
for (const [subject, schema, note] of steps) {
  const r = await call('POST', `/subjects/${encodeURIComponent(subject)}/versions`, { schema });
  const ok = r.status < 300;
  console.log(
    `${ok ? '✓' : '✗'} ${subject} -> ${ok ? `v${r.body.version}` : r.body.error.code}${note ? ` (${note})` : ''}`,
  );
  if (!ok && !note) process.exitCode = 1;
}
