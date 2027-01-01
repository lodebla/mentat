-- A Notebook lesson is transient, not a Tutor turn or an exercise. Only the cost belongs to the project.
ALTER TABLE provider_attempts
  ADD COLUMN notebook_project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  ADD COLUMN notebook_request_id uuid,
  ADD CONSTRAINT notebook_attempt_scope CHECK (
    (notebook_project_id IS NULL) = (notebook_request_id IS NULL)
    AND (notebook_project_id IS NULL OR (role = 'tutor' AND raw_output IS NULL AND partial_text IS NULL AND trace IS NULL AND error_message IS NULL))
  ),
  DROP CONSTRAINT provider_attempts_one_owner_check;
ALTER TABLE provider_attempts ADD CONSTRAINT provider_attempts_one_owner_check CHECK (
  num_nonnulls(verification_id, evaluation_run_id, performance_proposal_work_id, roadmap_generation_work_id,
    exercise_preparation_work_id, tutor_turn_id, artifact_id, notebook_project_id) = CASE WHEN detached_at IS NULL THEN 1 ELSE 0 END
);
CREATE UNIQUE INDEX provider_attempts_notebook_request_idx ON provider_attempts(notebook_project_id, notebook_request_id)
  WHERE notebook_project_id IS NOT NULL;
