CREATE TABLE exercise_preparations (
  work_id uuid PRIMARY KEY REFERENCES work_items(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  target_id text NOT NULL,
  target_revision text NOT NULL,
  target_statement text NOT NULL,
  level integer NOT NULL CHECK (level BETWEEN 1 AND 3),
  roadmap_version integer NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'admitted', 'hold', 'failed')),
  generator_config_id text REFERENCES model_configurations(model_config_id),
  solver_config_id text REFERENCES model_configurations(model_config_id),
  item_id text,
  failure text,
  draft jsonb,
  initial_checks jsonb,
  solver_input jsonb,
  solver_feedback jsonb,
  decision jsonb,
  final_item jsonb,
  final_checks jsonb,
  policy_version text NOT NULL DEFAULT 'exercise-preparation-v1',
  completed_at timestamptz
);
CREATE INDEX exercise_preparations_project_idx ON exercise_preparations(project_id);
CREATE UNIQUE INDEX exercise_preparations_item_idx ON exercise_preparations(project_id, item_id) WHERE status = 'admitted';
ALTER TABLE provider_attempts DROP CONSTRAINT provider_attempts_one_owner_check;
ALTER TABLE provider_attempts ADD COLUMN exercise_preparation_work_id uuid REFERENCES exercise_preparations(work_id) ON DELETE CASCADE;
ALTER TABLE provider_attempts ADD CONSTRAINT provider_attempts_one_owner_check CHECK (num_nonnulls(verification_id, evaluation_run_id, performance_proposal_work_id, roadmap_generation_work_id, exercise_preparation_work_id) = 1);
CREATE UNIQUE INDEX provider_attempts_exercise_preparation_number_idx ON provider_attempts (exercise_preparation_work_id, attempt_number) WHERE exercise_preparation_work_id IS NOT NULL;
