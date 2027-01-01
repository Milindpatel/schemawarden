import pg from 'pg';
import { loadConfig } from '../config.js';
import { migrate } from './migrate.js';

const config = loadConfig();
const pool = new pg.Pool({ connectionString: config.databaseUrl });
try {
  const applied = await migrate(pool);
  console.log(applied.length ? `applied: ${applied.join(', ')}` : 'database is up to date');
} finally {
  await pool.end();
}
