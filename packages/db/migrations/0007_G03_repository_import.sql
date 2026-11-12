CREATE TABLE repository_sources (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  project_id uuid NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
  url text NOT NULL,
  ref text NOT NULL,
  current_snapshot_id uuid,
  created_at timestamptz NOT NULL
);

CREATE TABLE repository_snapshots (
  id uuid PRIMARY KEY,
  source_id uuid NOT NULL REFERENCES repository_sources(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  commit_id text NOT NULL CHECK (commit_id ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$'),
  ref text NOT NULL,
  counts jsonb NOT NULL CHECK (jsonb_typeof(counts) = 'object'),
  import_report jsonb NOT NULL CHECK (jsonb_typeof(import_report) = 'object'),
  excluded_paths jsonb NOT NULL CHECK (jsonb_typeof(excluded_paths) = 'array'),
  created_at timestamptz NOT NULL,
  UNIQUE (id, account_id)
);

ALTER TABLE repository_sources
  ADD CONSTRAINT repository_sources_current_snapshot_fk
  FOREIGN KEY (current_snapshot_id) REFERENCES repository_snapshots(id) ON DELETE SET NULL;

CREATE INDEX repository_snapshots_source_created_idx ON repository_snapshots (source_id, created_at);

CREATE TABLE repository_contents (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  byte_size integer NOT NULL CHECK (byte_size >= 0),
  content bytea NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, digest)
);

CREATE TABLE repository_snapshot_files (
  snapshot_id uuid NOT NULL,
  account_id uuid NOT NULL,
  path text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('file', 'alias')),
  digest text NOT NULL,
  alias_target_path text,
  PRIMARY KEY (snapshot_id, path),
  FOREIGN KEY (snapshot_id, account_id) REFERENCES repository_snapshots(id, account_id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, digest) REFERENCES repository_contents(account_id, digest) ON DELETE CASCADE,
  CHECK ((kind = 'file' AND alias_target_path IS NULL) OR (kind = 'alias' AND alias_target_path IS NOT NULL))
);

CREATE INDEX repository_snapshot_files_path_idx ON repository_snapshot_files (account_id, path);

CREATE TABLE repository_imports (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  command_id uuid NOT NULL,
  work_id uuid NOT NULL UNIQUE REFERENCES work_items(id) ON DELETE CASCADE,
  url text NOT NULL,
  reference text,
  status text NOT NULL CHECK (status IN ('accepted', 'running', 'awaiting_reference', 'completed', 'failed', 'redirect_required', 'replaced')),
  redirect_url text,
  error_code text,
  message text,
  available_references jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(available_references) = 'array'),
  accepted_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  completed_at timestamptz,
  FOREIGN KEY (account_id, command_id) REFERENCES commands(account_id, command_id) ON DELETE CASCADE
);

CREATE INDEX repository_imports_project_latest_idx ON repository_imports (project_id, accepted_at DESC);
