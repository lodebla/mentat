ALTER TABLE exercise_evidences
  ADD COLUMN recall_outcome text CHECK (recall_outcome IN ('success', 'failure', 'not_measured')),
  ADD COLUMN fsrs_rating integer CHECK (fsrs_rating IN (1, 3)),
  ADD COLUMN recall_rule_version text,
  ADD COLUMN scheduler_policy_version text;

CREATE TABLE target_memory_states (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  target_id text NOT NULL,
  target_revision text NOT NULL,
  last_event_seq integer NOT NULL,
  memory jsonb NOT NULL,
  policy jsonb NOT NULL,
  PRIMARY KEY (project_id, target_id, target_revision)
);
CREATE TABLE memory_snapshots (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  exercise_id uuid NOT NULL REFERENCES exercise_administrations(id) ON DELETE CASCADE,
  event_id uuid NOT NULL REFERENCES project_events(event_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  event_seq integer NOT NULL,
  target_id text NOT NULL,
  target_revision text NOT NULL,
  memory jsonb NOT NULL,
  policy jsonb NOT NULL,
  UNIQUE (event_id, target_id, target_revision)
);
CREATE TABLE project_learning_cache (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  last_event_seq integer NOT NULL,
  learning jsonb NOT NULL
);
