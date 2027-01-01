# schemawarden

[![CI](https://github.com/Milindpatel/schemawarden/actions/workflows/ci.yml/badge.svg)](https://github.com/Milindpatel/schemawarden/actions/workflows/ci.yml)

**schemawarden** is a schema registry for JSON Schema: the piece of infrastructure that stops a producer from shipping an event or API payload that its consumers can no longer read. Its compatibility checker is written from scratch and is **sound by construction**: when it says a change is safe, every payload the old schema allows is accepted by the new one. A property-based test verifies this on more than a million generated payloads. When it says a change is breaking, it shows you **a minimal example payload that breaks**, not just a rule name. It runs on PostgreSQL, handles concurrent writers without race conditions, and ships with a CI-friendly CLI and a React dashboard.

```
✗ orders.placed-value [BACKWARD] checked against 4
    backward v4 REQUIRED_ADDED /required: reader requires "currency" which the writer may omit
    example payload: {"orderId":"3b241101-e2bb-4255-8caf-4136c566a962","customerId":"c","total":7}
```

## Features

- **From-scratch compatibility engine** for a draft 2020-12 subset: types (with `integer ⊂ number`), `enum`/`const`, string length/pattern/format, numeric ranges with exclusive bounds and exact integer reasoning, `multipleOf` divisibility, arrays, objects with the full **open vs closed content model**, `anyOf`, `oneOf` (with provable exclusivity via `const` discriminators), and local `$ref`.
- **Counterexamples for every break.** A seeded generator (it even generates strings from regex patterns) searches for a payload the writer accepts and the reader rejects, then a delta-debugging shrinker reduces it to the smallest such payload.
- **Strict parsing.** Keywords that affect validation but are not modelled (`if/then/else`, `patternProperties`, `allOf`, ...) are **rejected with a JSON pointer** instead of silently ignored. A checker that ignores an assertion will call breaking changes safe.
- **All seven Confluent-style modes**: `NONE`, `BACKWARD`, `FORWARD`, `FULL` and their `_TRANSITIVE` variants, set globally or per subject.
- **Registry semantics you would expect in production**: content-addressed documents (canonical JSON + SHA-256, so key order does not matter) with one global id across subjects, idempotent registration, version numbers that are never reused, soft delete → hard delete lifecycle with garbage collection of orphaned documents, lookup by document, and an append-only audit log.
- **Race-free registration.** The compatibility check runs while the subject row is locked, so two concurrent writers can't both pass against the same stale "latest" version.
- **Payload validation** endpoint and a structural **diff** of any two versions, with both compatibility directions included.
- **CLI for CI pipelines**: `schemawarden check` exits non-zero on breaking changes and prints the issues and an example payload. `register` and `validate` are also included.
- **React dashboard** with version timeline, diff view, a compatibility playground ("what if I ship this?") and a payload validator.
- Optional bearer-token auth for mutations, request size limits, health/readiness endpoints, Docker image, docker-compose.

## The content-model matrix

This is the rule that catches most teams by surprise, and the engine implements it exactly:

| Change                           | Closed object (`additionalProperties: false`) | Open object (default)                                                          |
| -------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------ |
| Add optional field, **BACKWARD** | ✅ safe                                       | ❌ `OPEN_CONTENT_CONSTRAINED`: old writers may already send it, with any shape |
| Add optional field, **FORWARD**  | ❌ `PROPERTY_NOT_ALLOWED`                     | ✅ safe                                                                        |
| Remove field, **BACKWARD**       | ❌ `PROPERTY_NOT_ALLOWED`                     | ✅ safe                                                                        |
| Add required field               | ❌ `REQUIRED_ADDED`                           | ❌ `REQUIRED_ADDED`                                                            |

Typed `additionalProperties` (for example `{ "type": "string" }`) gives you a middle ground: an open object can still evolve safely when new fields fit that type.

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    CLI["schemawarden CLI<br/>(CI gate)"]
    UI["React dashboard<br/>/ui"]
    SVC["Producers / consumers"]
  end

  subgraph API["Fastify HTTP API"]
    Routes["routes + zod validation<br/>auth hook, error mapping"]
  end

  subgraph Core["Schema core (pure, no I/O)"]
    Parser["parser<br/>strict keyword set, $ref"]
    Compat["compatibility engine<br/>writer ⊆ reader"]
    Gen["value generator<br/>+ regex generator"]
    Shrink["witness search<br/>+ shrinker"]
    Val["validator"]
    Diff["structural diff"]
  end

  subgraph Registry["Registry service"]
    Tx["register: lock subject row →<br/>idempotency → check → append"]
    Cache["LRU of parsed schemas<br/>keyed by fingerprint"]
  end

  PG[("PostgreSQL<br/>schemas · subjects ·<br/>subject_versions · events")]

  CLI --> Routes
  UI --> Routes
  SVC --> Routes
  Routes --> Tx
  Tx --> Compat
  Compat --> Shrink
  Shrink --> Gen
  Shrink --> Val
  Tx --> Cache --> Parser
  Tx --> PG
  Routes --> Diff
  Routes --> Val
```

**Register flow:** `INSERT … ON CONFLICT DO UPDATE` on the subject row (this takes a row lock for the transaction) → if an identical document is already live, return it (idempotent) → evaluate the mode against live versions → upsert the content-addressed document → append `subject_versions` using the subject's `next_version` counter → audit event → commit. A failed check rolls everything back, so no orphaned documents are left behind.

### Data model

| Table              | Purpose                                                                                             |
| ------------------ | --------------------------------------------------------------------------------------------------- |
| `schemas`          | immutable documents, `UNIQUE(fingerprint)`; the global schema id                                    |
| `subjects`         | per-subject mode override, `next_version` counter (versions never reused), soft-delete              |
| `subject_versions` | `(subject, version) → schema_id`; partial unique index: a document is live at most once per subject |
| `registry_config`  | global default mode                                                                                 |
| `events`           | append-only audit trail                                                                             |

## Tech stack

TypeScript 6 on Node.js 22 · Fastify 5 · PostgreSQL 16/17 (`pg`) · zod 4 · React 19 + Vite 8 · Vitest 5 · ESLint 10 + typescript-eslint · Prettier · Docker · GitHub Actions

## Quick start

**With Docker:**

```bash
docker compose up --build          # registry on http://localhost:8081, dashboard at /ui
SCHEMAWARDEN_URL=http://localhost:8081 npx tsx scripts/seed.ts   # optional demo data
```

**Local (Node 22 + a PostgreSQL you can reach):**

```bash
npm install
cp .env.example .env               # adjust DATABASE_URL if needed
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/schemawarden
npm run build
npm run migrate                    # also runs automatically on server start
npm start                          # http://localhost:8081  ·  dashboard: http://localhost:8081/ui/
npm run seed                       # registers a realistic history, including one rejected change
```

**Try it:**

```bash
# register
curl -s -XPOST localhost:8081/subjects/users-value/versions \
  -H 'content-type: application/json' \
  -d '{"schema":{"type":"object","additionalProperties":false,"required":["id"],"properties":{"id":{"type":"string"}}}}'

# what-if check (no writes) — adds a required field
curl -s -XPOST localhost:8081/compatibility/subjects/users-value/versions/latest \
  -H 'content-type: application/json' \
  -d '{"schema":{"type":"object","additionalProperties":false,"required":["id","email"],"properties":{"id":{"type":"string"},"email":{"type":"string"}}}}'

# CI gate over a directory of <subject>.json files
npm run cli -- check --dir examples/schemas        # exit 1 on breaking changes
npm run cli -- validate --subject orders.placed-value --payload examples/payload.json
```

### HTTP API

| Method & path                                              | Description                                                      |
| ---------------------------------------------------------- | ---------------------------------------------------------------- |
| `POST /subjects/:s/versions` `{schema}`                    | register (201 new, 200 unchanged, 409 incompatible, 422 invalid) |
| `GET /subjects` `?deleted=true&prefix=`                    | list subjects                                                    |
| `GET /subjects/:s/versions` · `/versions/:v\|latest`       | versions / one version (`/schema` for the raw document)          |
| `POST /subjects/:s` `{schema}`                             | lookup: is this document registered here?                        |
| `POST /compatibility/subjects/:s/versions/:v\|latest\|all` | dry-run check, optional `?mode=` override                        |
| `GET /subjects/:s/diff?from=&to=`                          | structural diff + backward/forward issues                        |
| `POST /subjects/:s/versions/:v/validate` `{payload}`       | validate a payload                                               |
| `DELETE /subjects/:s[/versions/:v]` `?permanent=true`      | soft delete, then hard delete                                    |
| `GET /schemas/ids/:id`                                     | document by global id + subjects that use it                     |
| `GET\|PUT /config[/:s]`, `DELETE /config/:s`               | compatibility mode (global / per subject)                        |
| `GET /events?subject=&limit=&before=`                      | audit log                                                        |
| `GET /healthz`, `/readyz`, `/meta`                         | health, readiness, supported keywords and stats                  |

Errors are always `{ "error": { "code", "message", "details" } }`. For a 409, `details` holds the full report: every issue with its JSON pointer, plus a witness payload.

## Testing

```bash
npm run lint            # eslint + prettier --check
npm run typecheck       # server, tests and dashboard
npm run test:unit       # parser, validator, regex generator, engine rules, shrinker, soundness fuzz
npm run test:integration  # needs PostgreSQL: TEST_DATABASE_URL (see .env.example)
npm test                # everything
FUZZ_PAIRS=20000 npm run test:unit   # heavier fuzz run
```

- **Soundness fuzz** (`test/unit/soundness.fuzz.test.ts`): generates random schemas, applies realistic evolution edits (add/remove properties and required fields, open/close objects, tighten bounds, widen types, grow/shrink enums, edit union branches) and checks both directions. For every pair the checker calls compatible, it samples writer payloads and asserts the reader accepts them all. A 20,000-pair run verifies about 1.25M payloads. The test also asserts that it exercises both verdicts heavily and that most breaks get a witness, so it cannot pass vacuously. I checked it catches real bugs by planting them one at a time (dropping the `maxItems` check, dropping the `required` check); each was caught within a few hundred pairs.
- **Integration tests** run against real PostgreSQL through Fastify's `inject`: idempotency and dedup, all modes including transitive, deletion lifecycle and GC, 25 parallel registrations getting contiguous versions, and the **stale-latest race** (two schemas that are each compatible with v1 but not with each other, registered concurrently: exactly one wins, in every round).
- **CLI tests** drive `runCli` end to end through an in-process fetch adapter.

## Design decisions & trade-offs

- **Soundness over completeness.** Questions that are undecidable or expensive, like regex inclusion or overlap of arbitrary `oneOf` branches, are answered conservatively: the checker may reject a change that is actually safe, but never the reverse. Patterns must be identical to be considered compatible, and `oneOf` exclusivity must be provable through types, enums or a shared `const` discriminator.
- **Reject, don't ignore.** Unknown assertion keywords fail registration with 422 and a pointer. Supporting a keyword later is additive; silently ignoring one corrupts every verdict that depends on it.
- **The static checker decides; witnesses explain.** Witness search is sampling-based and can miss, but it never decides compatibility. It only makes a verdict concrete. Shrinking keeps examples readable.
- **Row lock instead of advisory lock or `SERIALIZABLE`.** Locking the subject row serializes writers per subject only, gives a natural place for the `next_version` counter, and avoids serialization-failure retries. Different subjects register fully in parallel.
- **Content addressing.** Canonical JSON (sorted keys, normalized numbers) means formatting changes are not new versions, and the parsed-schema cache can be keyed by fingerprint, so it can never serve a stale entry, even across replicas.
- **Versions are never reused.** Hard-deleting v7 does not make the next registration v7. Consumers that cached "v7" will never silently get a different document.
- **Recursive `$ref` is rejected.** Compatibility of recursive types needs co-inductive reasoning. It's on the roadmap; until then the engine refuses rather than guesses.

## Roadmap

- Schema references across subjects (`$ref` to `subject@version`) with referential-integrity checks on delete
- Recursive schemas via co-inductive (assume-then-verify) subtyping
- `allOf` support through schema intersection, and `patternProperties`
- Regex-inclusion checking for common pattern shapes, reducing false breaks
- Subject-level `READONLY` mode and per-team API keys
- Mutation-testing harness that automates the planted-bug check of the fuzz suite
- OpenAPI description of the HTTP API and generated TypeScript client

See the repository issues for detailed proposals.

## License

MIT © Milind Patel
