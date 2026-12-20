-- An operator checks the requirements of one concrete L3 item. A graph edge alone is never a review.
CREATE TABLE study_target_links (
  work_id uuid NOT NULL REFERENCES exercise_preparations(work_id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  target_id text NOT NULL, target_revision text NOT NULL,
  criterion_id text, assessed_level smallint, probability double precision,
  confirmed_at timestamptz NOT NULL,
  PRIMARY KEY (work_id, target_id), UNIQUE(work_id, criterion_id),
  CHECK ((criterion_id IS NOT NULL AND assessed_level IS NOT NULL AND assessed_level IN (2,3) AND probability IS NULL)
    OR (criterion_id IS NULL AND assessed_level IS NULL AND probability IS NOT NULL AND probability > 0.9 AND probability <= 1))
);
CREATE INDEX study_target_links_project_idx ON study_target_links(project_id);
-- Bind only at evaluation. Replaying a history never adds retroactive credit for a subsequently confirmed link.
CREATE TABLE study_credits (
  id uuid PRIMARY KEY,
  evidence_id uuid NOT NULL REFERENCES exercise_evidences(id) ON DELETE CASCADE,
  work_id uuid NOT NULL, target_id text NOT NULL,
  met boolean,
  UNIQUE(evidence_id,target_id),
  FOREIGN KEY (work_id,target_id) REFERENCES study_target_links(work_id,target_id) ON DELETE CASCADE
);
CREATE INDEX study_credits_work_idx ON study_credits(work_id,target_id);
