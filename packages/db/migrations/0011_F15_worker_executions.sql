CREATE TABLE worker_executions (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL,
  work_id uuid,
  cycle_id uuid,
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  account_id uuid REFERENCES accounts(id) ON DELETE CASCADE,
  work_type text NOT NULL,
  priority integer NOT NULL,
  backend_pid integer NOT NULL,
  backend_started_at timestamptz NOT NULL,
  slot integer CHECK (slot > 0),
  queued_at timestamptz,
  claimed_at timestamptz NOT NULL,
  started_at timestamptz,
  completed_at timestamptz,
  outcome text
);
CREATE INDEX worker_executions_work_id_idx ON worker_executions(work_id);
