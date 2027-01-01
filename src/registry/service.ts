import type { Pool, PoolClient } from 'pg';
import {
  accepts,
  COMPATIBILITY_MODES,
  diffSchemas,
  evaluate,
  fingerprint,
  parseSchema,
  SchemaParseError,
  validate,
  type Change,
  type CompatibilityMode,
  type CompatibilityReport,
  type Issue,
  type JsonValue,
  type SchemaNode,
  type ValidationError,
} from '../schema/index.js';
import { RegistryError } from './errors.js';

export const SUBJECT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$/;

export type VersionRef = number | 'latest';

export interface VersionRecord {
  subject: string;
  version: number;
  id: number;
  fingerprint: string;
  schema: JsonValue;
  deleted: boolean;
  createdAt: string;
}

export interface SubjectSummary {
  name: string;
  latestVersion: number | null;
  versionCount: number;
  compatibility: CompatibilityMode | null;
  deleted: boolean;
  updatedAt: string;
}

export interface RegisterResult {
  id: number;
  version: number;
  created: boolean;
}

export interface EventRecord {
  id: number;
  at: string;
  kind: string;
  subject: string | null;
  version: number | null;
  schemaId: number | null;
  detail: JsonValue;
}

/**
 * Bounded LRU of parsed schemas keyed by content fingerprint. A fingerprint
 * names exactly one document, so entries can never go stale, even across
 * replicas or after ids are garbage-collected.
 */
class NodeCache {
  private readonly map = new Map<string, SchemaNode>();
  constructor(private readonly max = 2000) {}
  get(fp: string, doc: JsonValue): SchemaNode {
    const hit = this.map.get(fp);
    if (hit) {
      this.map.delete(fp);
      this.map.set(fp, hit);
      return hit;
    }
    const node = parseSchema(doc);
    this.map.set(fp, node);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value!);
    return node;
  }
}

export function parseVersionRef(raw: string): VersionRef {
  if (raw === 'latest' || raw === '-1') return 'latest';
  if (!/^\d{1,9}$/.test(raw) || Number(raw) < 1) {
    throw new RegistryError('INVALID_VERSION', `version must be a positive integer or "latest", got "${raw}"`);
  }
  return Number(raw);
}

export function assertMode(mode: string): CompatibilityMode {
  if (!(COMPATIBILITY_MODES as readonly string[]).includes(mode)) {
    throw new RegistryError('INVALID_REQUEST', `unknown compatibility mode "${mode}"`, {
      allowed: COMPATIBILITY_MODES,
    });
  }
  return mode as CompatibilityMode;
}

function assertSubject(subject: string): void {
  if (!SUBJECT_RE.test(subject)) {
    throw new RegistryError(
      'INVALID_SUBJECT',
      'subject must be 1-255 chars of letters, digits, ".", "_", ":" or "-" and start with a letter or digit',
    );
  }
}

function parseOrThrow(doc: unknown): SchemaNode {
  if (typeof doc !== 'boolean' && (typeof doc !== 'object' || doc === null || Array.isArray(doc))) {
    throw new RegistryError('INVALID_SCHEMA', 'schema must be a JSON object or boolean');
  }
  try {
    return parseSchema(doc);
  } catch (err) {
    if (err instanceof SchemaParseError) {
      throw new RegistryError('INVALID_SCHEMA', err.message, { path: err.path });
    }
    throw err;
  }
}

interface VersionRow {
  subject: string;
  version: number;
  schema_id: string;
  fingerprint: string;
  document: JsonValue;
  deleted: boolean;
  created_at: Date;
}

const toRecord = (r: VersionRow): VersionRecord => ({
  subject: r.subject,
  version: r.version,
  id: Number(r.schema_id),
  fingerprint: r.fingerprint,
  schema: r.document,
  deleted: r.deleted,
  createdAt: r.created_at.toISOString(),
});

const VERSION_SELECT = `
  SELECT sv.subject, sv.version, sv.schema_id, s.fingerprint, s.document, sv.deleted, sv.created_at
  FROM subject_versions sv JOIN schemas s ON s.id = sv.schema_id`;

export class Registry {
  private readonly cache = new NodeCache();

  constructor(private readonly pool: Pool) {}

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private async event(
    c: PoolClient,
    kind: string,
    subject: string | null,
    version: number | null,
    schemaId: number | null,
    detail: object = {},
  ) {
    await c.query('INSERT INTO events (kind, subject, version, schema_id, detail) VALUES ($1,$2,$3,$4,$5)', [
      kind,
      subject,
      version,
      schemaId,
      JSON.stringify(detail),
    ]);
  }

  // ---------------------------------------------------------------- config

  async globalMode(c: Pool | PoolClient = this.pool): Promise<CompatibilityMode> {
    const r = await c.query<{ compatibility: CompatibilityMode }>('SELECT compatibility FROM registry_config');
    return r.rows[0]!.compatibility;
  }

  async getConfig(subject?: string): Promise<{ compatibility: CompatibilityMode; source: 'subject' | 'global' }> {
    if (subject === undefined) return { compatibility: await this.globalMode(), source: 'global' };
    assertSubject(subject);
    const r = await this.pool.query<{ compatibility: CompatibilityMode | null }>(
      'SELECT compatibility FROM subjects WHERE name = $1',
      [subject],
    );
    const own = r.rows[0]?.compatibility;
    if (own) return { compatibility: own, source: 'subject' };
    return { compatibility: await this.globalMode(), source: 'global' };
  }

  async setConfig(mode: string, subject?: string): Promise<{ compatibility: CompatibilityMode }> {
    const m = assertMode(mode);
    return this.tx(async (c) => {
      if (subject === undefined) {
        await c.query('UPDATE registry_config SET compatibility = $1', [m]);
      } else {
        assertSubject(subject);
        await c.query(
          `INSERT INTO subjects (name, compatibility) VALUES ($1, $2)
           ON CONFLICT (name) DO UPDATE SET compatibility = EXCLUDED.compatibility`,
          [subject, m],
        );
      }
      await this.event(c, 'config.updated', subject ?? null, null, null, { compatibility: m });
      return { compatibility: m };
    });
  }

  async clearConfig(subject: string): Promise<void> {
    assertSubject(subject);
    await this.tx(async (c) => {
      const r = await c.query('UPDATE subjects SET compatibility = NULL WHERE name = $1', [subject]);
      if (r.rowCount === 0) throw new RegistryError('SUBJECT_NOT_FOUND', `subject "${subject}" not found`);
      await this.event(c, 'config.cleared', subject, null, null);
    });
  }

  // -------------------------------------------------------------- register

  /**
   * Register a schema under a subject.
   *
   * The subject row is locked (`INSERT .. ON CONFLICT DO UPDATE` takes a row
   * lock) for the whole transaction, and the compatibility check runs while
   * holding it. Without that, two writers could each pass the check against
   * the same "latest" version and both be appended, producing a history in
   * which adjacent versions were never checked against each other.
   */
  async register(subject: string, doc: unknown): Promise<RegisterResult> {
    assertSubject(subject);
    const node = parseOrThrow(doc);
    const fp = fingerprint(doc as JsonValue);

    return this.tx(async (c) => {
      const subj = (
        await c.query<{ compatibility: CompatibilityMode | null; next_version: number; deleted_at: Date | null }>(
          `INSERT INTO subjects (name) VALUES ($1)
           ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
           RETURNING compatibility, next_version, deleted_at`,
          [subject],
        )
      ).rows[0]!;

      const live = (
        await c.query<VersionRow>(`${VERSION_SELECT} WHERE sv.subject = $1 AND NOT sv.deleted ORDER BY sv.version`, [
          subject,
        ])
      ).rows;

      // Idempotency: an identical live document returns its existing version.
      const existing = live.find((v) => v.fingerprint === fp);
      if (existing) return { id: Number(existing.schema_id), version: existing.version, created: false };

      const mode = subj.compatibility ?? (await this.globalMode(c));
      const priors = live.map((v) => ({ version: v.version, node: this.cache.get(v.fingerprint, v.document) }));
      const report = evaluate(mode, node, priors);
      if (!report.compatible) {
        throw new RegistryError(
          'INCOMPATIBLE_SCHEMA',
          `schema is not ${mode} compatible with version(s) ${report.results
            .filter((r) => r.issues.length)
            .map((r) => r.againstVersion)
            .join(', ')} of "${subject}"`,
          report,
        );
      }

      const id = Number(
        (
          await c.query<{ id: string }>(
            `INSERT INTO schemas (fingerprint, document) VALUES ($1, $2)
             ON CONFLICT (fingerprint) DO UPDATE SET fingerprint = EXCLUDED.fingerprint
             RETURNING id`,
            [fp, JSON.stringify(doc)],
          )
        ).rows[0]!.id,
      );
      const version = subj.next_version;
      await c.query('INSERT INTO subject_versions (subject, version, schema_id) VALUES ($1, $2, $3)', [
        subject,
        version,
        id,
      ]);
      await c.query('UPDATE subjects SET next_version = $2, deleted_at = NULL WHERE name = $1', [subject, version + 1]);
      await this.event(c, 'version.registered', subject, version, id, { mode, revived: subj.deleted_at !== null });
      return { id, version, created: true };
    });
  }

  // ----------------------------------------------------------------- reads

  async listSubjects(opts: { includeDeleted?: boolean; prefix?: string } = {}): Promise<SubjectSummary[]> {
    const r = await this.pool.query<{
      name: string;
      compatibility: CompatibilityMode | null;
      deleted_at: Date | null;
      latest: number | null;
      count: string;
      updated: Date;
    }>(
      `SELECT s.name, s.compatibility, s.deleted_at,
              max(sv.version) FILTER (WHERE NOT sv.deleted) AS latest,
              count(sv.version) FILTER (WHERE NOT sv.deleted) AS count,
              greatest(s.created_at, max(sv.created_at)) AS updated
       FROM subjects s LEFT JOIN subject_versions sv ON sv.subject = s.name
       WHERE ($1::text IS NULL OR s.name LIKE $1 || '%')
       GROUP BY s.name
       HAVING $2::boolean OR (s.deleted_at IS NULL AND count(sv.version) FILTER (WHERE NOT sv.deleted) > 0)
       ORDER BY s.name`,
      [opts.prefix ?? null, opts.includeDeleted ?? false],
    );
    return r.rows.map((row) => ({
      name: row.name,
      latestVersion: row.latest,
      versionCount: Number(row.count),
      compatibility: row.compatibility,
      deleted: row.deleted_at !== null,
      updatedAt: row.updated.toISOString(),
    }));
  }

  async listVersions(subject: string, includeDeleted = false): Promise<VersionRecord[]> {
    assertSubject(subject);
    const rows = (
      await this.pool.query<VersionRow>(
        `${VERSION_SELECT} WHERE sv.subject = $1 AND ($2 OR NOT sv.deleted) ORDER BY sv.version`,
        [subject, includeDeleted],
      )
    ).rows;
    if (rows.length === 0) throw new RegistryError('SUBJECT_NOT_FOUND', `subject "${subject}" not found`);
    return rows.map(toRecord);
  }

  async getVersion(subject: string, ref: VersionRef, includeDeleted = false): Promise<VersionRecord> {
    assertSubject(subject);
    const r =
      ref === 'latest'
        ? await this.pool.query<VersionRow>(
            `${VERSION_SELECT} WHERE sv.subject = $1 AND NOT sv.deleted ORDER BY sv.version DESC LIMIT 1`,
            [subject],
          )
        : await this.pool.query<VersionRow>(
            `${VERSION_SELECT} WHERE sv.subject = $1 AND sv.version = $2 AND ($3 OR NOT sv.deleted)`,
            [subject, ref, includeDeleted],
          );
    const row = r.rows[0];
    if (!row) {
      const exists = await this.pool.query('SELECT 1 FROM subjects WHERE name = $1', [subject]);
      if (exists.rowCount === 0) throw new RegistryError('SUBJECT_NOT_FOUND', `subject "${subject}" not found`);
      throw new RegistryError('VERSION_NOT_FOUND', `version ${ref} of "${subject}" not found`);
    }
    return toRecord(row);
  }

  async getSchema(
    id: number,
  ): Promise<{ id: number; fingerprint: string; schema: JsonValue; subjects: { subject: string; version: number }[] }> {
    const r = await this.pool.query<{ fingerprint: string; document: JsonValue }>(
      'SELECT fingerprint, document FROM schemas WHERE id = $1',
      [id],
    );
    const row = r.rows[0];
    if (!row) throw new RegistryError('SCHEMA_NOT_FOUND', `schema id ${id} not found`);
    const subjects = (
      await this.pool.query<{ subject: string; version: number }>(
        'SELECT subject, version FROM subject_versions WHERE schema_id = $1 AND NOT deleted ORDER BY subject, version',
        [id],
      )
    ).rows;
    return { id, fingerprint: row.fingerprint, schema: row.document, subjects };
  }

  /** Is this exact document registered (live) under the subject? */
  async lookup(subject: string, doc: unknown): Promise<VersionRecord> {
    assertSubject(subject);
    parseOrThrow(doc);
    const fp = fingerprint(doc as JsonValue);
    const r = await this.pool.query<VersionRow>(
      `${VERSION_SELECT} WHERE sv.subject = $1 AND s.fingerprint = $2 AND NOT sv.deleted`,
      [subject, fp],
    );
    if (!r.rows[0]) throw new RegistryError('SCHEMA_NOT_FOUND', `schema is not registered under "${subject}"`);
    return toRecord(r.rows[0]);
  }

  // --------------------------------------------------------- compatibility

  async checkCompatibility(
    subject: string,
    doc: unknown,
    opts: { against?: VersionRef | 'all'; mode?: string } = {},
  ): Promise<CompatibilityReport & { subjectExists: boolean }> {
    assertSubject(subject);
    const node = parseOrThrow(doc);
    const configured = (await this.getConfig(subject)).compatibility;
    let mode = opts.mode ? assertMode(opts.mode) : configured;
    const live = (
      await this.pool.query<VersionRow>(
        `${VERSION_SELECT} WHERE sv.subject = $1 AND NOT sv.deleted ORDER BY sv.version`,
        [subject],
      )
    ).rows;
    let priors = live.map((v) => ({ version: v.version, node: this.cache.get(v.fingerprint, v.document) }));
    const against = opts.against ?? 'latest';
    if (typeof against === 'number') {
      priors = priors.filter((p) => p.version === against);
      if (priors.length === 0)
        throw new RegistryError('VERSION_NOT_FOUND', `version ${against} of "${subject}" not found`);
    } else if (against === 'all' && !mode.endsWith('_TRANSITIVE') && mode !== 'NONE') {
      mode = `${mode}_TRANSITIVE` as CompatibilityMode;
    }
    return { ...evaluate(mode, node, priors), subjectExists: live.length > 0 };
  }

  async diff(
    subject: string,
    from: VersionRef,
    to: VersionRef,
  ): Promise<{ from: number; to: number; changes: Change[]; backward: Issue[]; forward: Issue[] }> {
    const [a, b] = await Promise.all([this.getVersion(subject, from, true), this.getVersion(subject, to, true)]);
    const na = this.cache.get(a.fingerprint, a.schema);
    const nb = this.cache.get(b.fingerprint, b.schema);
    return {
      from: a.version,
      to: b.version,
      changes: diffSchemas(a.schema, b.schema),
      backward: accepts(na, nb),
      forward: accepts(nb, na),
    };
  }

  async validatePayload(
    subject: string,
    ref: VersionRef,
    payload: JsonValue,
  ): Promise<{ subject: string; version: number; valid: boolean; errors: ValidationError[] }> {
    const v = await this.getVersion(subject, ref);
    const errors = validate(this.cache.get(v.fingerprint, v.schema), payload);
    return { subject, version: v.version, valid: errors.length === 0, errors: errors.slice(0, 100) };
  }

  // ---------------------------------------------------------------- delete

  async deleteVersion(subject: string, version: number, permanent = false): Promise<number> {
    assertSubject(subject);
    return this.tx(async (c) => {
      await c.query('SELECT 1 FROM subjects WHERE name = $1 FOR UPDATE', [subject]);
      const row = (
        await c.query<{ deleted: boolean; schema_id: string }>(
          'SELECT deleted, schema_id FROM subject_versions WHERE subject = $1 AND version = $2',
          [subject, version],
        )
      ).rows[0];
      if (!row || (!permanent && row.deleted)) {
        throw new RegistryError('VERSION_NOT_FOUND', `version ${version} of "${subject}" not found`);
      }
      const schemaId = Number(row.schema_id);
      if (permanent) {
        if (!row.deleted) {
          throw new RegistryError(
            'NOT_SOFT_DELETED',
            `version ${version} of "${subject}" must be soft-deleted before it can be permanently deleted`,
          );
        }
        await c.query('DELETE FROM subject_versions WHERE subject = $1 AND version = $2', [subject, version]);
        await this.gcSchema(c, schemaId);
      } else {
        await c.query('UPDATE subject_versions SET deleted = true WHERE subject = $1 AND version = $2', [
          subject,
          version,
        ]);
      }
      await this.event(c, permanent ? 'version.purged' : 'version.deleted', subject, version, schemaId);
      return version;
    });
  }

  async deleteSubject(subject: string, permanent = false): Promise<number[]> {
    assertSubject(subject);
    return this.tx(async (c) => {
      const s = (
        await c.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM subjects WHERE name = $1 FOR UPDATE', [
          subject,
        ])
      ).rows[0];
      if (!s) throw new RegistryError('SUBJECT_NOT_FOUND', `subject "${subject}" not found`);
      const versions = (
        await c.query<{ version: number; schema_id: string; deleted: boolean }>(
          'SELECT version, schema_id, deleted FROM subject_versions WHERE subject = $1 ORDER BY version',
          [subject],
        )
      ).rows;
      if (permanent) {
        if (s.deleted_at === null) {
          throw new RegistryError(
            'NOT_SOFT_DELETED',
            `subject "${subject}" must be soft-deleted before it can be permanently deleted`,
          );
        }
        await c.query('DELETE FROM subjects WHERE name = $1', [subject]);
        for (const id of new Set(versions.map((v) => Number(v.schema_id)))) await this.gcSchema(c, id);
        await this.event(c, 'subject.purged', subject, null, null, { versions: versions.map((v) => v.version) });
        return versions.map((v) => v.version);
      }
      if (s.deleted_at !== null) throw new RegistryError('SUBJECT_NOT_FOUND', `subject "${subject}" not found`);
      const live = versions.filter((v) => !v.deleted).map((v) => v.version);
      await c.query('UPDATE subject_versions SET deleted = true WHERE subject = $1', [subject]);
      await c.query('UPDATE subjects SET deleted_at = now() WHERE name = $1', [subject]);
      await this.event(c, 'subject.deleted', subject, null, null, { versions: live });
      return live;
    });
  }

  /** Drop a schema document once no subject version (live or soft-deleted) references it. */
  private async gcSchema(c: PoolClient, id: number): Promise<void> {
    await c.query(
      'DELETE FROM schemas WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM subject_versions WHERE schema_id = $1)',
      [id],
    );
  }

  // ------------------------------------------------------------ audit/ops

  async events(opts: { subject?: string; limit?: number; before?: number } = {}): Promise<EventRecord[]> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
    const r = await this.pool.query<{
      id: string;
      at: Date;
      kind: string;
      subject: string | null;
      version: number | null;
      schema_id: string | null;
      detail: JsonValue;
    }>(
      `SELECT id, at, kind, subject, version, schema_id, detail FROM events
       WHERE ($1::text IS NULL OR subject = $1) AND ($2::bigint IS NULL OR id < $2)
       ORDER BY id DESC LIMIT $3`,
      [opts.subject ?? null, opts.before ?? null, limit],
    );
    return r.rows.map((e) => ({
      id: Number(e.id),
      at: e.at.toISOString(),
      kind: e.kind,
      subject: e.subject,
      version: e.version,
      schemaId: e.schema_id === null ? null : Number(e.schema_id),
      detail: e.detail,
    }));
  }

  async stats(): Promise<{ subjects: number; versions: number; schemas: number; mode: CompatibilityMode }> {
    const r = await this.pool.query<{ subjects: string; versions: string; schemas: string }>(
      `SELECT (SELECT count(*) FROM subjects WHERE deleted_at IS NULL) AS subjects,
              (SELECT count(*) FROM subject_versions WHERE NOT deleted) AS versions,
              (SELECT count(*) FROM schemas) AS schemas`,
    );
    const row = r.rows[0]!;
    return {
      subjects: Number(row.subjects),
      versions: Number(row.versions),
      schemas: Number(row.schemas),
      mode: await this.globalMode(),
    };
  }
}
