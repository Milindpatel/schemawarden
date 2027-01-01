import { z } from 'zod';

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1).default('postgres://postgres:postgres@localhost:5432/schemawarden'),
  PORT: z.coerce.number().int().min(0).max(65535).default(8081),
  HOST: z.string().default('0.0.0.0'),
  /** When set, every mutating request must send `Authorization: Bearer <key>`. */
  SCHEMAWARDEN_API_KEY: z.string().optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  MAX_SCHEMA_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(256 * 1024),
});

export interface AppConfig {
  databaseUrl: string;
  port: number;
  host: string;
  apiKey?: string;
  logLevel: string;
  maxSchemaBytes: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(
      `invalid configuration: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  const e = parsed.data;
  return {
    databaseUrl: e.DATABASE_URL,
    port: e.PORT,
    host: e.HOST,
    apiKey: e.SCHEMAWARDEN_API_KEY || undefined,
    logLevel: e.LOG_LEVEL,
    maxSchemaBytes: e.MAX_SCHEMA_BYTES,
  };
}
