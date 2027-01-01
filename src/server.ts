import pg from 'pg';
import { loadConfig } from './config.js';
import { migrate } from './db/migrate.js';
import { buildApp } from './http/app.js';
import { Registry } from './registry/service.js';

const config = loadConfig();
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });
await migrate(pool);

const app = await buildApp({
  registry: new Registry(pool),
  apiKey: config.apiKey,
  logLevel: config.logLevel,
  maxSchemaBytes: config.maxSchemaBytes,
});

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await app.listen({ port: config.port, host: config.host });
