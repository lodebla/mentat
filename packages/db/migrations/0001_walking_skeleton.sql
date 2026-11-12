CREATE TABLE accounts (
  id uuid PRIMARY KEY,
  email text NOT NULL,
  password_hash text NOT NULL,
  is_admin boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX accounts_email_unique ON accounts (lower(email));
CREATE UNIQUE INDEX accounts_single_admin_unique ON accounts (is_admin) WHERE is_admin = true;

CREATE TABLE bootstrap_codes (
  token_hash text PRIMARY KEY,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX sessions_account_active_idx ON sessions (account_id, expires_at) WHERE revoked_at IS NULL;

CREATE TABLE projects (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name text NOT NULL,
  status text NOT NULL CHECK (status IN ('creating', 'ready', 'failed')),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX projects_account_created_idx ON projects (account_id, created_at DESC);

CREATE TABLE commands (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  command_id uuid NOT NULL,
  command_type text NOT NULL,
  payload jsonb NOT NULL,
  project_id uuid NOT NULL,
  work_id uuid NOT NULL,
  seq integer NOT NULL,
  receipt jsonb NOT NULL,
  accepted_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, command_id)
);

CREATE TABLE work_items (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  command_id uuid NOT NULL,
  project_id uuid NOT NULL,
  work_type text NOT NULL,
  status text NOT NULL CHECK (status IN ('accepted', 'running', 'completed', 'failed')),
  accepted_seq integer NOT NULL,
  completed_seq integer,
  attempt_count integer NOT NULL DEFAULT 0,
  accepted_at timestamptz NOT NULL,
  queued_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  outcome jsonb,
  UNIQUE (account_id, command_id)
);
CREATE INDEX work_items_dispatch_idx ON work_items (accepted_at) WHERE status = 'accepted';

CREATE TABLE project_events (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  event_id uuid NOT NULL UNIQUE,
  event_type text NOT NULL,
  occurred_at timestamptz NOT NULL,
  caused_by uuid NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (project_id, seq)
);
