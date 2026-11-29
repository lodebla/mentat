CREATE TABLE static_artifacts (
  id uuid PRIMARY KEY,
  work_id uuid NOT NULL UNIQUE REFERENCES work_items(id) ON DELETE CASCADE,
  entry_id uuid NOT NULL REFERENCES tutor_entries(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('diagram','chart')),
  goal text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','ready','fallback')),
  source text,
  svg text,
  semantic_summary text,
  reason text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  measurements jsonb NOT NULL DEFAULT '[]'::jsonb
);
ALTER TABLE provider_attempts DROP CONSTRAINT provider_attempts_one_owner_check;
ALTER TABLE provider_attempts ADD COLUMN artifact_id uuid REFERENCES static_artifacts(id) ON DELETE CASCADE;
ALTER TABLE provider_attempts ADD CONSTRAINT provider_attempts_one_owner_check CHECK (num_nonnulls(verification_id, evaluation_run_id, performance_proposal_work_id, roadmap_generation_work_id, exercise_preparation_work_id, tutor_turn_id, artifact_id) = 1);
CREATE UNIQUE INDEX provider_attempts_artifact_number ON provider_attempts(artifact_id, attempt_number) WHERE artifact_id IS NOT NULL;
