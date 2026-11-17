-- E11: «La domanda non è chiara» is a sub-phase of the same administration, and the answer that
-- follows produces an `afterClarification` evidence (practice, not proof).
ALTER TABLE exercise_administrations ADD COLUMN answer_draft text;
ALTER TABLE exercise_evidences ADD COLUMN after_clarification boolean NOT NULL DEFAULT false;

CREATE TABLE exercise_clarifications (
  id uuid PRIMARY KEY,
  exercise_id uuid NOT NULL REFERENCES exercise_administrations(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  round integer NOT NULL CHECK (round >= 1),
  question text NOT NULL CHECK (length(btrim(question)) > 0),
  status text NOT NULL CHECK (status IN ('pending', 'running', 'explained', 'failed')),
  explanation text,
  failure_reason text,
  asked_at timestamptz NOT NULL,
  explained_at timestamptz,
  UNIQUE (exercise_id, round),
  CHECK ((status = 'explained') = (explanation IS NOT NULL AND explained_at IS NOT NULL))
);
CREATE UNIQUE INDEX exercise_clarifications_one_open_idx ON exercise_clarifications (exercise_id)
  WHERE status IN ('pending', 'running');
CREATE INDEX exercise_clarifications_project_idx ON exercise_clarifications (project_id);
