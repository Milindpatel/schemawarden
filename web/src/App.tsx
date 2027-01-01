import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api,
  ApiError,
  type CompatReport,
  type DiffResult,
  type EventRecord,
  type Meta,
  type SubjectSummary,
  type VersionRecord,
} from './api';

type Tab = 'schema' | 'diff' | 'check' | 'validate';

const pretty = (v: unknown) => JSON.stringify(v, null, 2);

function useAsync<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [state, setState] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: true });
  const run = useCallback(() => {
    setState((s) => ({ ...s, loading: true }));
    fn()
      .then((data) => setState({ data, loading: false }))
      .catch((e: Error) => setState({ error: e.message, loading: false }));
  }, deps);
  useEffect(run, [run]);
  return { ...state, reload: run };
}

export function App() {
  const meta = useAsync<Meta>(api.meta, []);
  const subjects = useAsync<SubjectSummary[]>(api.subjects, []);
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    if (!selected && subjects.data?.length) setSelected(subjects.data[0]!.name);
  }, [subjects.data, selected]);

  const visible = (subjects.data ?? []).filter((s) => s.name.toLowerCase().includes(filter.toLowerCase()));

  return (
    <div className="shell">
      <header className="masthead">
        <div className="brand">
          <span className="seal" aria-hidden>
            §
          </span>
          <div>
            <h1>schemawarden</h1>
            <p>JSON Schema registry · every break comes with a counterexample</p>
          </div>
        </div>
        {meta.data && (
          <dl className="stats">
            <div>
              <dt>subjects</dt>
              <dd>{meta.data.subjects}</dd>
            </div>
            <div>
              <dt>live versions</dt>
              <dd>{meta.data.versions}</dd>
            </div>
            <div>
              <dt>documents</dt>
              <dd>{meta.data.schemas}</dd>
            </div>
            <div>
              <dt>default mode</dt>
              <dd className="mono">{meta.data.mode}</dd>
            </div>
          </dl>
        )}
      </header>

      <aside className="sidebar">
        <input
          className="search"
          placeholder="Filter subjects…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          aria-label="Filter subjects"
        />
        {subjects.error && <p className="error">{subjects.error}</p>}
        {subjects.data?.length === 0 && (
          <p className="muted small">
            No subjects yet. Run <code>npm run seed</code> or POST to <code>/subjects/:name/versions</code>.
          </p>
        )}
        <ul className="subjects">
          {visible.map((s) => (
            <li key={s.name}>
              <button className={s.name === selected ? 'active' : ''} onClick={() => setSelected(s.name)}>
                <span className="name">{s.name}</span>
                <span className="ver">v{s.latestVersion}</span>
              </button>
            </li>
          ))}
        </ul>
      </aside>

      <main className="main">
        {selected ? (
          <SubjectView
            key={selected}
            subject={selected}
            modes={meta.data?.modes ?? []}
            onChange={() => {
              subjects.reload();
              meta.reload();
            }}
          />
        ) : (
          <p className="muted">Select a subject.</p>
        )}
      </main>
    </div>
  );
}

function SubjectView({ subject, modes, onChange }: { subject: string; modes: string[]; onChange: () => void }) {
  const versions = useAsync<VersionRecord[]>(() => api.versions(subject), [subject]);
  const config = useAsync(() => api.config(subject), [subject]);
  const events = useAsync<EventRecord[]>(() => api.events(subject), [subject]);
  const [current, setCurrent] = useState<number | null>(null);
  const [tab, setTab] = useState<Tab>('schema');

  const list = versions.data ?? [];
  const active = list.find((v) => v.version === current) ?? list[list.length - 1];
  const previous = active ? list[list.indexOf(active) - 1] : undefined;

  return (
    <section>
      <div className="subject-head">
        <h2 className="mono">{subject}</h2>
        {config.data && (
          <span className={`badge ${config.data.source}`} title={`mode set at ${config.data.source} level`}>
            {config.data.compatibility}
            {config.data.source === 'global' ? ' · inherited' : ''}
          </span>
        )}
      </div>

      <ol className="timeline" aria-label="versions">
        {list.map((v) => (
          <li key={v.version}>
            <button className={v === active ? 'active' : ''} onClick={() => setCurrent(v.version)}>
              <strong>v{v.version}</strong>
              <span>id {v.id}</span>
              <time>{new Date(v.createdAt).toLocaleString()}</time>
            </button>
          </li>
        ))}
      </ol>

      <nav className="tabs">
        {(['schema', 'diff', 'check', 'validate'] as Tab[]).map((t) => (
          <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
            {t === 'check' ? 'compatibility playground' : t === 'diff' ? 'diff vs previous' : t}
          </button>
        ))}
      </nav>

      {active && tab === 'schema' && (
        <div className="panel">
          <p className="muted small mono">sha256 {active.fingerprint}</p>
          <pre className="code">{pretty(active.schema)}</pre>
        </div>
      )}
      {active && tab === 'diff' && <DiffPanel subject={subject} to={active} from={previous} />}
      {active && tab === 'check' && (
        <CheckPanel
          subject={subject}
          seed={active.schema}
          modes={modes}
          onRegistered={() => {
            versions.reload();
            events.reload();
            onChange();
          }}
        />
      )}
      {active && tab === 'validate' && <ValidatePanel subject={subject} version={active.version} />}

      <h3 className="section">Activity</h3>
      <ul className="events">
        {(events.data ?? []).map((e) => (
          <li key={e.id}>
            <time>{new Date(e.at).toLocaleString()}</time>
            <span className="mono">{e.kind}</span>
            {e.version !== null && <span>v{e.version}</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}

function IssueList({ issues }: { issues: { code: string; path: string; message: string }[] }) {
  if (issues.length === 0) return <p className="ok">✓ compatible</p>;
  return (
    <ul className="issues">
      {issues.map((i, n) => (
        <li key={n}>
          <span className="code-tag">{i.code}</span>
          <span className="mono path">{i.path || '#'}</span>
          <span>{i.message}</span>
        </li>
      ))}
    </ul>
  );
}

function DiffPanel({ subject, from, to }: { subject: string; from?: VersionRecord; to: VersionRecord }) {
  const diff = useAsync<DiffResult | null>(
    () => (from ? api.diff(subject, from.version, to.version) : Promise.resolve(null)),
    [subject, from?.version, to.version],
  );
  if (!from) return <div className="panel muted">v{to.version} is the first version.</div>;
  if (!diff.data) return <div className="panel muted">{diff.error ?? 'loading…'}</div>;
  return (
    <div className="panel grid2">
      <div>
        <h4>
          Changes v{from.version} → v{to.version}
        </h4>
        <ul className="changes">
          {diff.data.changes.map((c, i) => (
            <li key={i} className={c.op}>
              <span className="op">{c.op === 'added' ? '+' : c.op === 'removed' ? '−' : '~'}</span>
              <span className="mono">{c.path}</span>
              <span className="mono muted">
                {c.op !== 'added' && JSON.stringify(c.before)}
                {c.op === 'changed' && ' → '}
                {c.op !== 'removed' && JSON.stringify(c.after)}
              </span>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <h4>Backward (new reads old data)</h4>
        <IssueList issues={diff.data.backward} />
        <h4>Forward (old reads new data)</h4>
        <IssueList issues={diff.data.forward} />
      </div>
    </div>
  );
}

function CheckPanel({
  subject,
  seed,
  modes,
  onRegistered,
}: {
  subject: string;
  seed: unknown;
  modes: string[];
  onRegistered: () => void;
}) {
  const [text, setText] = useState(() => pretty(seed));
  const [mode, setMode] = useState('');
  const [against, setAgainst] = useState('latest');
  const [report, setReport] = useState<CompatReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [registerMsg, setRegisterMsg] = useState<string | null>(null);

  const parsed = useMemo(() => {
    try {
      return { value: JSON.parse(text) as unknown };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [text]);

  async function check() {
    setError(null);
    setRegisterMsg(null);
    if (parsed.error) return setError(`invalid JSON: ${parsed.error}`);
    try {
      setReport(await api.check(subject, parsed.value, mode, against));
    } catch (e) {
      setReport(null);
      setError((e as ApiError).message);
    }
  }

  async function register() {
    setError(null);
    try {
      const res = await fetch(`/subjects/${encodeURIComponent(subject)}/versions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ schema: parsed.value }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error?.message ?? res.statusText);
      setRegisterMsg(
        body.created ? `registered as v${body.version} (id ${body.id})` : `unchanged: already v${body.version}`,
      );
      onRegistered();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className="panel grid2">
      <div>
        <label className="small muted" htmlFor="candidate">
          Candidate schema
        </label>
        <textarea
          id="candidate"
          className="editor"
          spellCheck={false}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="row">
          <select value={mode} onChange={(e) => setMode(e.target.value)} aria-label="mode">
            <option value="">subject mode</option>
            {modes.map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
          <select value={against} onChange={(e) => setAgainst(e.target.value)} aria-label="against">
            <option value="latest">vs latest</option>
            <option value="all">vs all versions</option>
          </select>
          <button className="primary" onClick={check}>
            Check
          </button>
          <button onClick={register} disabled={!report?.compatible}>
            Register
          </button>
        </div>
        {error && <p className="error">{error}</p>}
        {registerMsg && <p className="ok">{registerMsg}</p>}
      </div>
      <div>
        {report ? (
          <>
            <p className={report.compatible ? 'verdict ok' : 'verdict bad'}>
              {report.compatible ? 'Compatible' : 'Breaking change'} <span className="mono small">{report.mode}</span>
            </p>
            {report.results.map((r, i) => (
              <div key={i} className="pair">
                <h4>
                  {r.direction} vs v{r.againstVersion}
                </h4>
                <IssueList issues={r.issues} />
                {r.witness !== undefined && (
                  <>
                    <p className="small muted">Example payload that breaks:</p>
                    <pre className="code witness">{pretty(r.witness)}</pre>
                  </>
                )}
              </div>
            ))}
          </>
        ) : (
          <p className="muted">Edit the schema and press Check. Nothing is written until you Register.</p>
        )}
      </div>
    </div>
  );
}

function ValidatePanel({ subject, version }: { subject: string; version: number }) {
  const [text, setText] = useState('{\n  \n}');
  const [result, setResult] = useState<{ valid: boolean; errors: { path: string; message: string }[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function run() {
    setError(null);
    try {
      setResult(await api.validate(subject, version, JSON.parse(text)));
    } catch (e) {
      setResult(null);
      setError((e as Error).message);
    }
  }
  return (
    <div className="panel grid2">
      <div>
        <label className="small muted" htmlFor="payload">
          Payload to validate against v{version}
        </label>
        <textarea
          id="payload"
          className="editor"
          spellCheck={false}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="row">
          <button className="primary" onClick={run}>
            Validate
          </button>
        </div>
        {error && <p className="error">{error}</p>}
      </div>
      <div>
        {result &&
          (result.valid ? (
            <p className="verdict ok">Valid</p>
          ) : (
            <>
              <p className="verdict bad">Invalid</p>
              <ul className="issues">
                {result.errors.map((e, i) => (
                  <li key={i}>
                    <span className="mono path">{e.path || '#'}</span>
                    <span>{e.message}</span>
                  </li>
                ))}
              </ul>
            </>
          ))}
      </div>
    </div>
  );
}
