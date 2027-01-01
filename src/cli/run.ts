import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';

export interface CliIO {
  fetch: typeof fetch;
  out: (line: string) => void;
  err: (line: string) => void;
  env: NodeJS.ProcessEnv;
}

const USAGE = `schemawarden <command> [options]

Commands:
  check     Check every schemas/<subject>.json against the registry (no writes)
  register  Register every schema file, in filename order
  validate  Validate a JSON payload file against a subject version

Options:
  --url <url>        Registry URL (env SCHEMAWARDEN_URL, default http://localhost:8081)
  --dir <path>       Directory of <subject>.json files (default ./schemas)
  --api-key <key>    API key for register (env SCHEMAWARDEN_API_KEY)
  --mode <mode>      Override the compatibility mode for check
  --subject <name>   Subject for validate
  --version <v>      Version for validate (default latest)
  --payload <file>   Payload file for validate
  --json             Machine-readable output

Exit codes: 0 ok, 1 incompatible / invalid, 2 usage or transport error`;

interface Issue {
  code: string;
  path: string;
  message: string;
}
interface PairResult {
  againstVersion: number;
  direction: string;
  issues: Issue[];
  witness?: unknown;
}

async function loadSchemas(dir: string): Promise<{ subject: string; file: string; schema: unknown }[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.json')).sort();
  const out = [];
  for (const f of files) {
    const text = await readFile(join(dir, f), 'utf8');
    let schema: unknown;
    try {
      schema = JSON.parse(text);
    } catch (e) {
      throw new Error(`${f}: invalid JSON (${(e as Error).message})`, { cause: e });
    }
    out.push({ subject: basename(f, '.json'), file: f, schema });
  }
  return out;
}

export async function runCli(argv: string[], io: CliIO): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        url: { type: 'string' },
        dir: { type: 'string', default: 'schemas' },
        'api-key': { type: 'string' },
        mode: { type: 'string' },
        subject: { type: 'string' },
        version: { type: 'string', default: 'latest' },
        payload: { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (e) {
    io.err((e as Error).message);
    io.err(USAGE);
    return 2;
  }
  const { values, positionals } = parsed;
  const command = positionals[0];
  if (values.help || !command) {
    io.out(USAGE);
    return command || values.help ? 0 : 2;
  }
  const base = (values.url ?? io.env.SCHEMAWARDEN_URL ?? 'http://localhost:8081').replace(/\/$/, '');
  const apiKey = values['api-key'] ?? io.env.SCHEMAWARDEN_API_KEY;

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await io.fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
  };

  try {
    if (command === 'check' || command === 'register') {
      const schemas = await loadSchemas(values.dir!);
      if (schemas.length === 0) {
        io.err(`no *.json schema files in ${values.dir}`);
        return 2;
      }
      let failed = 0;
      const report: unknown[] = [];
      for (const s of schemas) {
        const enc = encodeURIComponent(s.subject);
        if (command === 'check') {
          const q = values.mode ? `?mode=${encodeURIComponent(values.mode)}` : '';
          const r = await call('POST', `/compatibility/subjects/${enc}/versions/latest${q}`, { schema: s.schema });
          if (r.status !== 200) {
            failed++;
            report.push({ subject: s.subject, error: r.body.error });
            if (!values.json) io.out(`✗ ${s.subject}: ${(r.body.error as { message?: string })?.message}`);
            continue;
          }
          const results = r.body.results as PairResult[];
          const ok = r.body.compatible === true;
          report.push({ subject: s.subject, compatible: ok, mode: r.body.mode, results });
          if (!ok) failed++;
          if (!values.json) {
            const against = (r.body.checkedVersions as number[]).join(', ') || 'nothing (new subject)';
            io.out(`${ok ? '✓' : '✗'} ${s.subject} [${r.body.mode}] checked against ${against}`);
            for (const pr of results.filter((x) => x.issues.length)) {
              for (const i of pr.issues)
                io.out(`    ${pr.direction} v${pr.againstVersion} ${i.code} ${i.path || '#'}: ${i.message}`);
              if (pr.witness !== undefined) io.out(`    example payload: ${JSON.stringify(pr.witness)}`);
            }
          }
        } else {
          const r = await call('POST', `/subjects/${enc}/versions`, { schema: s.schema });
          const ok = r.status === 200 || r.status === 201;
          if (!ok) failed++;
          report.push({ subject: s.subject, status: r.status, ...r.body });
          if (!values.json) {
            io.out(
              ok
                ? `✓ ${s.subject} v${r.body.version} (id ${r.body.id}${r.body.created ? '' : ', unchanged'})`
                : `✗ ${s.subject}: ${(r.body.error as { message?: string })?.message}`,
            );
          }
        }
      }
      if (values.json) io.out(JSON.stringify(report, null, 2));
      else io.out(`${schemas.length - failed}/${schemas.length} ok`);
      return failed ? 1 : 0;
    }

    if (command === 'validate') {
      if (!values.subject || !values.payload) {
        io.err('validate needs --subject and --payload');
        return 2;
      }
      const payload = JSON.parse(await readFile(values.payload, 'utf8'));
      const r = await call(
        'POST',
        `/subjects/${encodeURIComponent(values.subject)}/versions/${encodeURIComponent(values.version!)}/validate`,
        { payload },
      );
      if (r.status !== 200) {
        io.err(`error: ${(r.body.error as { message?: string })?.message ?? r.status}`);
        return 2;
      }
      if (values.json) io.out(JSON.stringify(r.body, null, 2));
      else if (r.body.valid) io.out(`✓ valid against ${values.subject} v${r.body.version}`);
      else {
        io.out(`✗ invalid against ${values.subject} v${r.body.version}`);
        for (const e of r.body.errors as { path: string; message: string }[])
          io.out(`    ${e.path || '#'}: ${e.message}`);
      }
      return r.body.valid ? 0 : 1;
    }

    io.err(`unknown command "${command}"`);
    io.err(USAGE);
    return 2;
  } catch (e) {
    io.err(`error: ${(e as Error).message}`);
    return 2;
  }
}
