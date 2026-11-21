-- A contestation is a persistent fact about one evidence. The evidence, the answer and the verdict are never rewritten: validity is a
-- projection of these rows (§4.8). One contestation per evidence, however many commands arrive.
-- `case_record` is the case for the human evaluation queue: exercise, answer, verdict and reason as they were when contested.
-- A contested case is a reference case only after an independent human evaluation, never by itself.
CREATE TABLE evidence_contestations (
  event_id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  evidence_id uuid NOT NULL UNIQUE REFERENCES exercise_evidences(id) ON DELETE CASCADE,
  exercise_id uuid NOT NULL REFERENCES exercise_administrations(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  reason text,
  cause_note text,
  case_record jsonb NOT NULL,
  reference_status text NOT NULL DEFAULT 'awaiting_human_review' CHECK (reference_status IN ('awaiting_human_review', 'reference')),
  contested_at timestamptz NOT NULL
);
CREATE INDEX evidence_contestations_project_idx ON evidence_contestations(project_id, seq);

-- A late contestation recalculates Elo chronologically over the evidences still valid. The recalculation is a fact of its own, named by the
-- contestation that caused it: the original updates stay on the administrations as they were applied.
CREATE TABLE elo_recalculations (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  caused_by_evidence_id uuid NOT NULL REFERENCES exercise_evidences(id) ON DELETE CASCADE,
  event_id uuid NOT NULL,
  seq integer NOT NULL,
  reason text NOT NULL CHECK (reason IN ('evidence_excluded')),
  target_id text NOT NULL,
  target_revision text NOT NULL,
  level integer NOT NULL CHECK (level BETWEEN 1 AND 3),
  state jsonb NOT NULL,
  updates jsonb NOT NULL,
  recalculated_at timestamptz NOT NULL
);
CREATE INDEX elo_recalculations_scope_idx ON elo_recalculations(project_id, target_id, target_revision, level, seq DESC);
