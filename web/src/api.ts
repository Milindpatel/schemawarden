export interface SubjectSummary {
  name: string;
  latestVersion: number | null;
  versionCount: number;
  compatibility: string | null;
  deleted: boolean;
  updatedAt: string;
}
export interface VersionRecord {
  subject: string;
  version: number;
  id: number;
  fingerprint: string;
  schema: unknown;
  deleted: boolean;
  createdAt: string;
}
export interface Issue {
  code: string;
  path: string;
  message: string;
}
export interface PairResult {
  againstVersion: number;
  direction: 'backward' | 'forward';
  issues: Issue[];
  witness?: unknown;
}
export interface CompatReport {
  mode: string;
  compatible: boolean;
  checkedVersions: number[];
  results: PairResult[];
  subjectExists: boolean;
}
export interface DiffResult {
  from: number;
  to: number;
  changes: { op: string; path: string; before?: unknown; after?: unknown }[];
  backward: Issue[];
  forward: Issue[];
}
export interface EventRecord {
  id: number;
  at: string;
  kind: string;
  subject: string | null;
  version: number | null;
}
export interface Meta {
  modes: string[];
  subjects: number;
  versions: number;
  schemas: number;
  mode: string;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
  const text = await res.text();
  const body = text ? JSON.parse(text) : undefined;
  if (!res.ok) throw new ApiError(body?.error?.message ?? res.statusText, res.status, body?.error?.details);
  return body as T;
}

const enc = encodeURIComponent;

export const api = {
  meta: () => call<Meta>('/meta'),
  subjects: () => call<SubjectSummary[]>('/subjects'),
  versions: (s: string) => call<VersionRecord[]>(`/subjects/${enc(s)}/versions`),
  config: (s: string) => call<{ compatibility: string; source: string }>(`/config/${enc(s)}`),
  diff: (s: string, from: number, to: number) => call<DiffResult>(`/subjects/${enc(s)}/diff?from=${from}&to=${to}`),
  events: (s?: string) => call<EventRecord[]>(`/events?limit=30${s ? `&subject=${enc(s)}` : ''}`),
  check: (s: string, schema: unknown, mode: string, against: string) =>
    call<CompatReport>(`/compatibility/subjects/${enc(s)}/versions/${against}${mode ? `?mode=${mode}` : ''}`, {
      method: 'POST',
      body: JSON.stringify({ schema }),
    }),
  validate: (s: string, version: number, payload: unknown) =>
    call<{ valid: boolean; errors: { path: string; message: string }[] }>(
      `/subjects/${enc(s)}/versions/${version}/validate`,
      { method: 'POST', body: JSON.stringify({ payload }) },
    ),
};
