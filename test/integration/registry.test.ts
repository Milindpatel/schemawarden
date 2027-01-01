import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closedObject, createHarness, type Harness } from './helpers.js';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.reset();
});

const v1 = closedObject({ id: { type: 'string' } }, ['id']);
const v2 = closedObject({ id: { type: 'string' }, email: { type: 'string', format: 'email' } }, ['id']);

async function register(subject: string, schema: unknown) {
  return h.app.inject({ method: 'POST', url: `/subjects/${subject}/versions`, payload: { schema } });
}

describe('registration', () => {
  it('assigns versions, deduplicates documents by fingerprint and is idempotent', async () => {
    const a = await register('users-value', v1);
    expect(a.statusCode).toBe(201);
    expect(a.json()).toEqual({ id: 1, version: 1, created: true });

    // same document, different key order: no new version
    const again = await register('users-value', {
      required: ['id'],
      additionalProperties: false,
      properties: { id: { type: 'string' } },
      type: 'object',
    });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ id: 1, version: 1, created: false });

    const b = await register('users-value', v2);
    expect(b.json()).toMatchObject({ id: 2, version: 2 });

    // the same document under another subject reuses the global id
    const other = await register('admins-value', v1);
    expect(other.json()).toMatchObject({ id: 1, version: 1 });

    const byId = await h.app.inject({ url: '/schemas/ids/1' });
    expect(byId.json().subjects).toEqual([
      { subject: 'admins-value', version: 1 },
      { subject: 'users-value', version: 1 },
    ]);
  });

  it('rejects incompatible schemas with a structured report and a witness payload', async () => {
    await register('orders', v1);
    const bad = await register('orders', closedObject({ id: { type: 'integer' } }, ['id']));
    expect(bad.statusCode).toBe(409);
    const err = bad.json().error;
    expect(err.code).toBe('INCOMPATIBLE_SCHEMA');
    expect(err.details.results[0].issues[0]).toMatchObject({ code: 'TYPE_NARROWED', path: '/properties/id' });
    expect(typeof err.details.results[0].witness.id).toBe('string');
    // nothing was written
    const versions = await h.app.inject({ url: '/subjects/orders/versions' });
    expect(versions.json()).toHaveLength(1);
    expect((await h.pool.query('SELECT count(*)::int AS n FROM schemas')).rows[0].n).toBe(1);
  });

  it('refuses unsupported or malformed schemas with 422 and a pointer', async () => {
    const r = await register('x', { type: 'object', properties: { a: { if: {} } } });
    expect(r.statusCode).toBe(422);
    expect(r.json().error).toMatchObject({ code: 'INVALID_SCHEMA', details: { path: '/properties/a' } });
    const arr = await register('x', [1, 2]);
    expect(arr.statusCode).toBe(400);
  });

  it('validates subject names and version refs', async () => {
    expect((await register('bad%20name', v1)).statusCode).toBe(400);
    expect((await h.app.inject({ url: '/subjects/x/versions/zero' })).statusCode).toBe(400);
    expect((await h.app.inject({ url: '/subjects/missing/versions/latest' })).json().error.code).toBe(
      'SUBJECT_NOT_FOUND',
    );
  });
});

describe('compatibility modes', () => {
  const max = (n: number) => ({ type: 'integer', minimum: 0, maximum: n });

  it('BACKWARD checks latest only; BACKWARD_TRANSITIVE checks the full history', async () => {
    await h.app.inject({ method: 'PUT', url: '/config/nums', payload: { compatibility: 'NONE' } });
    await register('nums', max(60));
    await register('nums', max(50));
    await h.app.inject({ method: 'PUT', url: '/config/nums', payload: { compatibility: 'BACKWARD' } });

    const latestOnly = await h.app.inject({
      method: 'POST',
      url: '/compatibility/subjects/nums/versions/latest',
      payload: { schema: max(55) },
    });
    expect(latestOnly.json()).toMatchObject({ compatible: true, checkedVersions: [2] });

    const all = await h.app.inject({
      method: 'POST',
      url: '/compatibility/subjects/nums/versions/all',
      payload: { schema: max(55) },
    });
    expect(all.json()).toMatchObject({ compatible: false, mode: 'BACKWARD_TRANSITIVE', checkedVersions: [1, 2] });
    expect(all.json().results[0].witness).toBe(60);

    await h.app.inject({ method: 'PUT', url: '/config/nums', payload: { compatibility: 'BACKWARD_TRANSITIVE' } });
    expect((await register('nums', max(55))).statusCode).toBe(409);
    expect((await register('nums', max(70))).statusCode).toBe(201);
  });

  it('subject config overrides the global default and can be cleared', async () => {
    expect((await h.app.inject({ url: '/config/s' })).json()).toEqual({ compatibility: 'BACKWARD', source: 'global' });
    await h.app.inject({ method: 'PUT', url: '/config', payload: { compatibility: 'FULL' } });
    await h.app.inject({ method: 'PUT', url: '/config/s', payload: { compatibility: 'NONE' } });
    expect((await h.app.inject({ url: '/config/s' })).json()).toEqual({ compatibility: 'NONE', source: 'subject' });
    expect((await h.app.inject({ method: 'DELETE', url: '/config/s' })).statusCode).toBe(204);
    expect((await h.app.inject({ url: '/config/s' })).json()).toEqual({ compatibility: 'FULL', source: 'global' });
    const bad = await h.app.inject({ method: 'PUT', url: '/config', payload: { compatibility: 'SIDEWAYS' } });
    expect(bad.statusCode).toBe(400);
  });

  it('FORWARD mode rejects adding a field to a closed schema', async () => {
    await h.app.inject({ method: 'PUT', url: '/config/evt', payload: { compatibility: 'FORWARD' } });
    await register('evt', v1);
    const r = await register('evt', v2);
    expect(r.statusCode).toBe(409);
    expect(r.json().error.details.results[0].issues[0].code).toBe('PROPERTY_NOT_ALLOWED');
  });

  it('check endpoint supports a mode override and new subjects', async () => {
    const fresh = await h.app.inject({
      method: 'POST',
      url: '/compatibility/subjects/brand-new/versions/latest',
      payload: { schema: v1 },
    });
    expect(fresh.json()).toMatchObject({ compatible: true, subjectExists: false });
    await register('s', v1);
    const r = await h.app.inject({
      method: 'POST',
      url: '/compatibility/subjects/s/versions/1?mode=FULL',
      payload: { schema: v2 },
    });
    expect(r.json()).toMatchObject({ compatible: false, mode: 'FULL' });
    expect(r.json().results.map((x: { direction: string }) => x.direction)).toEqual(['backward', 'forward']);
  });
});

describe('concurrency', () => {
  it('parallel registrations get contiguous, unique versions', async () => {
    await h.app.inject({ method: 'PUT', url: '/config/burst', payload: { compatibility: 'NONE' } });
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) => h.registry.register('burst', { type: 'string', maxLength: i + 1 })),
    );
    expect(results.map((r) => r.version).sort((a, b) => a - b)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
  });

  it('two writers cannot both slip past the check against a stale latest', async () => {
    await h.registry.register('race', v1);
    const a = closedObject({ id: { type: 'string' }, x: { type: 'string' } }, ['id']);
    const b = closedObject({ id: { type: 'string' }, x: { type: 'integer' } }, ['id']);
    // Each is BACKWARD compatible with v1, but not with each other.
    for (let round = 0; round < 5; round++) {
      await h.reset();
      await h.registry.register('race', v1);
      const settled = await Promise.allSettled([h.registry.register('race', a), h.registry.register('race', b)]);
      expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
      expect(settled.filter((s) => s.status === 'rejected')).toHaveLength(1);
    }
  });

  it('concurrent registration of the same document yields one version', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => h.registry.register('same', v1)));
    expect(new Set(results.map((r) => r.version))).toEqual(new Set([1]));
    expect(results.filter((r) => r.created)).toHaveLength(1);
  });
});

describe('deletion lifecycle', () => {
  it('soft delete hides a version, hard delete requires soft first, versions are never reused', async () => {
    await register('life', v1);
    await register('life', v2);
    expect(
      (await h.app.inject({ method: 'DELETE', url: '/subjects/life/versions/2?permanent=true' })).json().error.code,
    ).toBe('NOT_SOFT_DELETED');
    expect((await h.app.inject({ method: 'DELETE', url: '/subjects/life/versions/2' })).json()).toEqual({ version: 2 });
    expect((await h.app.inject({ url: '/subjects/life/versions/latest' })).json().version).toBe(1);
    expect((await h.app.inject({ url: '/subjects/life/versions/2?deleted=true' })).json().deleted).toBe(true);
    expect((await h.app.inject({ method: 'DELETE', url: '/subjects/life/versions/2?permanent=true' })).statusCode).toBe(
      200,
    );
    // schema 2 is now unreferenced and garbage-collected
    expect((await h.app.inject({ url: '/schemas/ids/2' })).statusCode).toBe(404);
    const next = await register('life', closedObject({ id: { type: 'string' }, n: { type: 'integer' } }, ['id']));
    expect(next.json().version).toBe(3);
  });

  it('subject delete, revive and purge', async () => {
    await register('gone', v1);
    expect((await h.app.inject({ method: 'DELETE', url: '/subjects/gone?permanent=true' })).statusCode).toBe(409);
    expect((await h.app.inject({ method: 'DELETE', url: '/subjects/gone' })).json()).toEqual({ versions: [1] });
    expect((await h.app.inject({ url: '/subjects' })).json()).toEqual([]);
    expect((await h.app.inject({ url: '/subjects?deleted=true' })).json()[0]).toMatchObject({
      name: 'gone',
      deleted: true,
    });
    // registering again revives the subject; history is not checked against deleted versions
    const revived = await register('gone', closedObject({ other: { type: 'boolean' } }));
    expect(revived.json().version).toBe(2);
    await h.app.inject({ method: 'DELETE', url: '/subjects/gone' });
    expect((await h.app.inject({ method: 'DELETE', url: '/subjects/gone?permanent=true' })).json()).toEqual({
      versions: [1, 2],
    });
    expect((await h.pool.query('SELECT count(*)::int AS n FROM schemas')).rows[0].n).toBe(0);
  });
});

describe('reads, lookup, diff, validation, audit', () => {
  it('lookup finds the registered version for a document', async () => {
    await register('lk', v1);
    const r = await h.app.inject({ method: 'POST', url: '/subjects/lk', payload: { schema: v1 } });
    expect(r.json()).toMatchObject({ subject: 'lk', version: 1, id: 1 });
    const miss = await h.app.inject({ method: 'POST', url: '/subjects/lk', payload: { schema: v2 } });
    expect(miss.statusCode).toBe(404);
  });

  it('diff reports structural changes and both compatibility directions', async () => {
    await register('df', v1);
    await register('df', v2);
    const r = (await h.app.inject({ url: '/subjects/df/diff?from=1&to=latest' })).json();
    expect(r.changes).toEqual([{ op: 'added', path: '/properties/email', after: { type: 'string', format: 'email' } }]);
    expect(r.backward).toEqual([]);
    expect(r.forward[0].code).toBe('PROPERTY_NOT_ALLOWED');
  });

  it('validates payloads against a version', async () => {
    await register('val', v2);
    const ok = await h.app.inject({
      method: 'POST',
      url: '/subjects/val/versions/latest/validate',
      payload: { payload: { id: 'a', email: 'a@example.com' } },
    });
    expect(ok.json()).toMatchObject({ valid: true, version: 1 });
    const bad = await h.app.inject({
      method: 'POST',
      url: '/subjects/val/versions/1/validate',
      payload: { payload: { email: 'nope', extra: 1 } },
    });
    expect(bad.json().valid).toBe(false);
    expect(
      bad
        .json()
        .errors.map((e: { path: string }) => e.path)
        .sort(),
    ).toEqual(['', '/email', '/extra']);
  });

  it('records an audit trail', async () => {
    await register('au', v1);
    await h.app.inject({ method: 'DELETE', url: '/subjects/au/versions/1' });
    const events = (await h.app.inject({ url: '/events?subject=au' })).json();
    expect(events.map((e: { kind: string }) => e.kind)).toEqual(['version.deleted', 'version.registered']);
    const meta = (await h.app.inject({ url: '/meta' })).json();
    expect(meta).toMatchObject({ subjects: 1, versions: 0, mode: 'BACKWARD' });
  });
});

describe('http edge cases', () => {
  it('returns 400 for malformed JSON and 413 for oversized bodies', async () => {
    const bad = await h.app.inject({
      method: 'POST',
      url: '/subjects/x/versions',
      headers: { 'content-type': 'application/json' },
      payload: '{"schema": ',
    });
    expect(bad.statusCode).toBe(400);
    const huge = await h.app.inject({
      method: 'POST',
      url: '/subjects/x/versions',
      payload: { schema: { description: 'x'.repeat(300 * 1024) } },
    });
    expect(huge.statusCode).toBe(413);
  });
});
