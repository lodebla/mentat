CREATE TABLE tutor_turns (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  activation_version integer NOT NULL,
  status text NOT NULL CHECK (status IN ('accepted', 'running', 'completed', 'failed')),
  started_at timestamptz NOT NULL,
  completed_at timestamptz
);
CREATE UNIQUE INDEX tutor_turns_one_active_session ON tutor_turns (session_id) WHERE status IN ('accepted', 'running');
CREATE INDEX tutor_turns_running_project ON tutor_turns (project_id) WHERE status = 'running';
CREATE TABLE tutor_entries (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  turn_id uuid NOT NULL REFERENCES tutor_turns(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  author text NOT NULL CHECK (author IN ('learner', 'tutor')),
  text text NOT NULL,
  action text CHECK (action IN ('ask', 'explain')),
  options jsonb,
  UNIQUE (project_id, seq)
);
ALTER TABLE provider_attempts DROP CONSTRAINT provider_attempts_one_owner_check;
ALTER TABLE provider_attempts ADD COLUMN tutor_turn_id uuid REFERENCES tutor_turns(id) ON DELETE CASCADE;
ALTER TABLE provider_attempts ADD CONSTRAINT provider_attempts_one_owner_check CHECK (num_nonnulls(verification_id, evaluation_run_id, performance_proposal_work_id, roadmap_generation_work_id, exercise_preparation_work_id, tutor_turn_id) = 1);
CREATE UNIQUE INDEX provider_attempts_tutor_number_idx ON provider_attempts (tutor_turn_id, attempt_number) WHERE tutor_turn_id IS NOT NULL;
