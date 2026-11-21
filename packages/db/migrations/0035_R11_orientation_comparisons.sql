-- R11: the pedagogical record of each direct check against the orientation it met, on the same target and revision.
-- Iterazione reads it from the first use; it is kept whatever the telemetry choices, and it is never a learner discrepancy:
-- skipping the pretest or not following the advice only makes a case `unverified`.
CREATE TABLE orientation_comparisons (
  evidence_id uuid PRIMARY KEY REFERENCES exercise_evidences(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  target_id text NOT NULL,
  target_revision text NOT NULL,
  level integer NOT NULL CHECK (level BETWEEN 1 AND 3),
  kind text NOT NULL CHECK (kind IN ('direct', 'inferred', 'unverified')),
  orientation_status text CHECK (orientation_status IN ('verified_l2', 'presumed_known', 'needs_check', 'unassessed')),
  orientation_id text,
  observed_verdict text NOT NULL,
  recorded_at timestamptz NOT NULL
);
CREATE INDEX orientation_comparisons_project ON orientation_comparisons (project_id, target_id, target_revision);
