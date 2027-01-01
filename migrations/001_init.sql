-- Immutable, content-addressed schema documents. A document registered under
-- many subjects is stored once and keeps one global id.
CREATE TABLE schemas (
  id          BIGSERIAL PRIMARY KEY,
  fingerprint TEXT NOT NULL UNIQUE,
  document    JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE subjects (
  name          TEXT PRIMARY KEY,
  compatibility TEXT,                       -- NULL = inherit global default
  next_version  INTEGER NOT NULL DEFAULT 1, -- versions are never reused, even after hard delete
  deleted_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT subjects_compat_chk CHECK (compatibility IS NULL OR compatibility IN
    ('NONE','BACKWARD','BACKWARD_TRANSITIVE','FORWARD','FORWARD_TRANSITIVE','FULL','FULL_TRANSITIVE'))
);

CREATE TABLE subject_versions (
  subject    TEXT    NOT NULL REFERENCES subjects(name) ON DELETE CASCADE,
  version    INTEGER NOT NULL,
  schema_id  BIGINT  NOT NULL REFERENCES schemas(id),
  deleted    BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (subject, version)
);
-- the same document can be live at most once per subject
CREATE UNIQUE INDEX subject_versions_live_schema ON subject_versions (subject, schema_id) WHERE NOT deleted;
CREATE INDEX subject_versions_schema ON subject_versions (schema_id);

CREATE TABLE registry_config (
  singleton     BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  compatibility TEXT NOT NULL DEFAULT 'BACKWARD'
);
INSERT INTO registry_config DEFAULT VALUES;

-- Append-only audit trail of every state change.
CREATE TABLE events (
  id         BIGSERIAL PRIMARY KEY,
  at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind       TEXT NOT NULL,
  subject    TEXT,
  version    INTEGER,
  schema_id  BIGINT,
  detail     JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX events_subject ON events (subject, id DESC);
