import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import { closedObject, createHarness, type Harness } from './helpers.js';

let h: Harness;
const KEY = 'test-key-123';

beforeAll(async () => {
  h = await createHarness({ apiKey: KEY });
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.reset();
});

/** fetch implementation that routes into the in-process Fastify app */
const injectFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const res = await h.app.inject({
    method: (init?.method ?? 'GET') as 'GET',
    url: url.pathname + url.search,
    headers: init?.headers as Record<string, string>,
    payload: init?.body as string | undefined,
  });
  return new Response(res.body || null, { status: res.statusCode, headers: { 'content-type': 'application/json' } });
};

function io(env: Record<string, string> = {}) {
  const lines: string[] = [];
  return {
    lines,
    io: { fetch: injectFetch, out: (l: string) => lines.push(l), err: (l: string) => lines.push(l), env },
  };
}

describe('API key', () => {
  it('protects mutations but leaves reads and dry-run checks open', async () => {
    const schema = { type: 'string' };
    const denied = await h.app.inject({ method: 'POST', url: '/subjects/a/versions', payload: { schema } });
    expect(denied.statusCode).toBe(401);
    const wrong = await h.app.inject({
      method: 'POST',
      url: '/subjects/a/versions',
      headers: { authorization: 'Bearer nope' },
      payload: { schema },
    });
    expect(wrong.statusCode).toBe(401);
    const ok = await h.app.inject({
      method: 'POST',
      url: '/subjects/a/versions',
      headers: { authorization: `Bearer ${KEY}` },
      payload: { schema },
    });
    expect(ok.statusCode).toBe(201);
    expect((await h.app.inject({ url: '/subjects' })).statusCode).toBe(200);
    const check = await h.app.inject({
      method: 'POST',
      url: '/compatibility/subjects/a/versions/latest',
      payload: { schema },
    });
    expect(check.statusCode).toBe(200);
    expect((await h.app.inject({ method: 'PUT', url: '/config', payload: { compatibility: 'NONE' } })).statusCode).toBe(
      401,
    );
  });
});

describe('CLI', () => {
  it('register then check a directory of schemas, failing CI on a breaking change', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sw-'));
    await writeFile(join(dir, 'users.json'), JSON.stringify(closedObject({ id: { type: 'string' } }, ['id'])));
    await writeFile(join(dir, 'events.json'), JSON.stringify({ type: 'integer', minimum: 0 }));

    const reg = io({ SCHEMAWARDEN_API_KEY: KEY });
    expect(await runCli(['register', '--dir', dir, '--url', 'http://registry'], reg.io)).toBe(0);
    expect(reg.lines.at(-1)).toBe('2/2 ok');

    const unchanged = io();
    expect(await runCli(['check', '--dir', dir, '--url', 'http://registry'], unchanged.io)).toBe(0);

    await writeFile(join(dir, 'users.json'), JSON.stringify(closedObject({ id: { type: 'string' } }, ['id', 'email'])));
    const broken = io();
    expect(await runCli(['check', '--dir', dir, '--url', 'http://registry'], broken.io)).toBe(1);
    const text = broken.lines.join('\n');
    expect(text).toContain('✗ users [BACKWARD]');
    expect(text).toContain('REQUIRED_ADDED');
    expect(text).toContain('1/2 ok');
  });

  it('validates a payload file and reports usage errors', async () => {
    await h.registry.register('pay', closedObject({ n: { type: 'integer' } }, ['n']));
    const dir = await mkdtemp(join(tmpdir(), 'sw-'));
    const file = join(dir, 'p.json');
    await writeFile(file, JSON.stringify({ n: 'x' }));
    const v = io();
    expect(await runCli(['validate', '--subject', 'pay', '--payload', file, '--url', 'http://r'], v.io)).toBe(1);
    expect(v.lines.join('\n')).toContain('/n: expected integer');
    const usage = io();
    expect(await runCli(['frobnicate'], usage.io)).toBe(2);
    expect(await runCli(['validate'], io().io)).toBe(2);
  });
});
