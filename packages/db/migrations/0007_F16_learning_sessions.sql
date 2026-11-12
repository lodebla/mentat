ALTER TABLE projects
  ADD COLUMN activation_version integer NOT NULL DEFAULT 0 CHECK (activation_version >= 0);

CREATE TABLE learning_sessions (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  node_id text NOT NULL CHECK (length(btrim(node_id)) > 0 AND length(node_id) <= 128),
  status text NOT NULL CHECK (status IN ('active', 'suspended')),
  activation_version integer NOT NULL CHECK (activation_version >= 1),
  started_at timestamptz NOT NULL,
  activated_at timestamptz NOT NULL,
  suspended_at timestamptz,
  UNIQUE (id, project_id)
);

CREATE UNIQUE INDEX learning_sessions_one_active_per_project_idx
  ON learning_sessions (project_id)
  WHERE status = 'active';
CREATE INDEX learning_sessions_project_history_idx
  ON learning_sessions (project_id, started_at, id);

ALTER TABLE exercise_administrations
  ADD COLUMN session_id uuid;

ALTER TABLE exercise_administrations
  ADD CONSTRAINT exercise_administrations_session_project_fk
  FOREIGN KEY (session_id, project_id) REFERENCES learning_sessions (id, project_id);

CREATE INDEX exercise_administrations_session_idx
  ON exercise_administrations (session_id, shown_at, id)
  WHERE session_id IS NOT NULL;
