ALTER TABLE model_verifications
  ADD COLUMN project_id uuid REFERENCES projects(id) ON DELETE SET NULL,
  ADD COLUMN project_after_seq integer,
  ADD CONSTRAINT model_verifications_project_cursor_check
    CHECK (project_id IS NULL OR (project_after_seq IS NOT NULL AND project_after_seq >= 0));

CREATE INDEX model_verifications_project_status_idx
  ON model_verifications (project_id, status)
  WHERE project_id IS NOT NULL;

ALTER TABLE provider_attempts
  ADD COLUMN partial_text text,
  ADD COLUMN partial_text_at timestamptz,
  ADD COLUMN partial_text_retracted boolean NOT NULL DEFAULT false;
