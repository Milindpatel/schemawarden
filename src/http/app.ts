import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { COMPATIBILITY_MODES, SUPPORTED_KEYWORDS, KNOWN_FORMATS, type JsonValue } from '../schema/index.js';
import { RegistryError } from '../registry/errors.js';
import { parseVersionRef, type Registry } from '../registry/service.js';

export interface AppOptions {
  registry: Registry;
  apiKey?: string;
  logLevel?: string;
  maxSchemaBytes?: number;
  /** directory with the built dashboard; defaults to web/dist when present */
  uiDir?: string | false;
}

const SchemaBody = z.object({ schema: z.union([z.record(z.string(), z.unknown()), z.boolean()]) });
const ModeBody = z.object({ compatibility: z.string() });
const PayloadBody = z.object({ payload: z.unknown() });

const bool = (v: unknown) => v === 'true' || v === '1';

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body);
  if (!r.success) {
    throw new RegistryError(
      'INVALID_REQUEST',
      r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
    );
  }
  return r.data;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** POSTs that only read state; they stay open even when an API key is configured. */
const READ_ONLY_POSTS = [/^\/compatibility\//, /^\/subjects\/[^/]+$/, /\/validate$/];

function isMutation(req: FastifyRequest): boolean {
  const path = req.url.split('?')[0]!;
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return false;
  if (req.method === 'POST' && READ_ONLY_POSTS.some((re) => re.test(path))) return false;
  return true;
}

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const { registry } = opts;
  const app = Fastify({
    logger: { level: opts.logLevel ?? 'info' },
    bodyLimit: opts.maxSchemaBytes ?? 256 * 1024,
  });

  app.addHook('onRequest', async (req) => {
    if (!opts.apiKey || !isMutation(req)) return;
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!safeEqual(token, opts.apiKey)) throw new RegistryError('UNAUTHORIZED', 'missing or invalid API key');
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof RegistryError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const e = err as { statusCode?: number; code?: string; message: string };
    if (e.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.status(413).send({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'request body is too large' } });
    }
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      return reply.status(e.statusCode).send({ error: { code: 'INVALID_REQUEST', message: e.message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'internal error' } });
  });

  // ------------------------------------------------------------- health
  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async () => {
    await registry.stats();
    return { ok: true };
  });
  app.get('/meta', async () => ({
    modes: COMPATIBILITY_MODES,
    supportedKeywords: SUPPORTED_KEYWORDS,
    assertedFormats: KNOWN_FORMATS,
    ...(await registry.stats()),
  }));

  // ------------------------------------------------------------- subjects
  app.get<{ Querystring: { deleted?: string; prefix?: string } }>('/subjects', async (req) =>
    registry.listSubjects({ includeDeleted: bool(req.query.deleted), prefix: req.query.prefix }),
  );

  app.get<{ Params: { subject: string }; Querystring: { deleted?: string } }>(
    '/subjects/:subject/versions',
    async (req) => registry.listVersions(req.params.subject, bool(req.query.deleted)),
  );

  app.get<{ Params: { subject: string; version: string }; Querystring: { deleted?: string } }>(
    '/subjects/:subject/versions/:version',
    async (req) =>
      registry.getVersion(req.params.subject, parseVersionRef(req.params.version), bool(req.query.deleted)),
  );

  app.get<{ Params: { subject: string; version: string } }>(
    '/subjects/:subject/versions/:version/schema',
    async (req) => (await registry.getVersion(req.params.subject, parseVersionRef(req.params.version))).schema,
  );

  app.post<{ Params: { subject: string } }>('/subjects/:subject/versions', async (req, reply) => {
    const { schema } = parseBody(SchemaBody, req.body);
    const result = await registry.register(req.params.subject, schema);
    return reply.status(result.created ? 201 : 200).send(result);
  });

  app.post<{ Params: { subject: string } }>('/subjects/:subject', async (req) => {
    const { schema } = parseBody(SchemaBody, req.body);
    return registry.lookup(req.params.subject, schema);
  });

  app.delete<{ Params: { subject: string }; Querystring: { permanent?: string } }>(
    '/subjects/:subject',
    async (req) => ({ versions: await registry.deleteSubject(req.params.subject, bool(req.query.permanent)) }),
  );

  app.delete<{ Params: { subject: string; version: string }; Querystring: { permanent?: string } }>(
    '/subjects/:subject/versions/:version',
    async (req) => {
      const ref = parseVersionRef(req.params.version);
      const version = ref === 'latest' ? (await registry.getVersion(req.params.subject, 'latest')).version : ref;
      return { version: await registry.deleteVersion(req.params.subject, version, bool(req.query.permanent)) };
    },
  );

  app.get<{ Params: { subject: string }; Querystring: { from?: string; to?: string } }>(
    '/subjects/:subject/diff',
    async (req) => {
      if (!req.query.from || !req.query.to) throw new RegistryError('INVALID_REQUEST', '"from" and "to" are required');
      return registry.diff(req.params.subject, parseVersionRef(req.query.from), parseVersionRef(req.query.to));
    },
  );

  app.post<{ Params: { subject: string; version: string } }>(
    '/subjects/:subject/versions/:version/validate',
    async (req) => {
      const body = parseBody(PayloadBody, req.body);
      if (body.payload === undefined) throw new RegistryError('INVALID_REQUEST', 'payload: Required');
      return registry.validatePayload(
        req.params.subject,
        parseVersionRef(req.params.version),
        body.payload as JsonValue,
      );
    },
  );

  // ------------------------------------------------------------- schemas
  app.get<{ Params: { id: string } }>('/schemas/ids/:id', async (req) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1)
      throw new RegistryError('INVALID_REQUEST', 'id must be a positive integer');
    return registry.getSchema(id);
  });

  // -------------------------------------------------------- compatibility
  app.post<{ Params: { subject: string; version: string }; Querystring: { mode?: string } }>(
    '/compatibility/subjects/:subject/versions/:version',
    async (req) => {
      const { schema } = parseBody(SchemaBody, req.body);
      const against = req.params.version === 'all' ? 'all' : parseVersionRef(req.params.version);
      return registry.checkCompatibility(req.params.subject, schema, { against, mode: req.query.mode });
    },
  );

  // ------------------------------------------------------------- config
  app.get('/config', async () => registry.getConfig());
  app.put('/config', async (req) => registry.setConfig(parseBody(ModeBody, req.body).compatibility));
  app.get<{ Params: { subject: string } }>('/config/:subject', async (req) => registry.getConfig(req.params.subject));
  app.put<{ Params: { subject: string } }>('/config/:subject', async (req) =>
    registry.setConfig(parseBody(ModeBody, req.body).compatibility, req.params.subject),
  );
  app.delete<{ Params: { subject: string } }>('/config/:subject', async (req, reply) => {
    await registry.clearConfig(req.params.subject);
    return reply.status(204).send();
  });

  // ------------------------------------------------------------- audit
  app.get<{ Querystring: { subject?: string; limit?: string; before?: string } }>('/events', async (req) =>
    registry.events({
      subject: req.query.subject,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
      before: req.query.before ? Number(req.query.before) : undefined,
    }),
  );

  // ------------------------------------------------------------- dashboard
  const defaultUi = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist');
  const uiDir = opts.uiDir === undefined ? defaultUi : opts.uiDir;
  if (uiDir && existsSync(uiDir)) {
    await app.register(fastifyStatic, { root: uiDir, prefix: '/ui/' });
    app.get('/', async (_req, reply) => reply.redirect('/ui/'));
  }

  return app;
}
