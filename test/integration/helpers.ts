import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { migrate } from '../../src/db/migrate.js';
import { buildApp } from '../../src/http/app.js';
import { Registry } from '../../src/registry/service.js';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/schemawarden_test';

export interface Harness {
  pool: pg.Pool;
  registry: Registry;
  app: FastifyInstance;
  reset: () => Promise<void>;
  close: () => Promise<void>;
}

export async function createHarness(opts: { apiKey?: string } = {}): Promise<Harness> {
  const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 30 });
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(pool);
  const registry = new Registry(pool);
  const app = await buildApp({ registry, apiKey: opts.apiKey, logLevel: 'silent', uiDir: false });
  await app.ready();
  return {
    pool,
    registry,
    app,
    reset: async () => {
      await pool.query('TRUNCATE events, subject_versions, subjects, schemas RESTART IDENTITY CASCADE');
      await pool.query(`UPDATE registry_config SET compatibility = 'BACKWARD'`);
    },
    close: async () => {
      await app.close();
      await pool.end();
    },
  };
}

export const closedObject = (props: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties: props,
  required,
  additionalProperties: false,
});
