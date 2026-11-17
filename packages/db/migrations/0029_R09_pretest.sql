-- R09: pretest offer and runs, and learner-requested test-outs. Both consume Esercizi administrations.
CREATE TABLE project_pretest_offers (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  offered_at timestamptz NOT NULL,
  choice text CHECK (choice IN ('start', 'skip')),
  chosen_at timestamptz
);

CREATE TABLE assessment_runs (
  id uuid PRIMARY KEY,
  -- Start order: the injected clock may give several runs the same timestamp.
  ordinal bigserial NOT NULL,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('pretest', 'test_out')),
  concept_id text,
  status text NOT NULL CHECK (status IN ('running', 'concluded')),
  started_at timestamptz NOT NULL,
  concluded_at timestamptz,
  conclusion_reason text CHECK (conclusion_reason IN ('exhausted', 'limit', 'stopped')),
  proposal jsonb,
  selected_concept_id text,
  selected_at timestamptz,
  CHECK ((status = 'concluded') = (concluded_at IS NOT NULL AND conclusion_reason IS NOT NULL)),
  CHECK ((kind = 'test_out') = (concept_id IS NOT NULL))
);
CREATE UNIQUE INDEX assessment_runs_one_running ON assessment_runs (project_id) WHERE status = 'running';
CREATE INDEX assessment_runs_project ON assessment_runs (project_id, kind, ordinal);

ALTER TABLE exercise_administrations ADD COLUMN assessment_run_id uuid REFERENCES assessment_runs(id) ON DELETE SET NULL;
CREATE INDEX exercise_administrations_assessment_run ON exercise_administrations (assessment_run_id) WHERE assessment_run_id IS NOT NULL;
