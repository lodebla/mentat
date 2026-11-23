ALTER TABLE repository_imports
  ADD COLUMN excluded_paths jsonb CHECK (jsonb_typeof(excluded_paths) = 'array'),
  ADD COLUMN reapply_exclusions boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT repository_imports_reapply_exclusions_check
    CHECK (NOT reapply_exclusions OR (purpose = 'update' AND excluded_paths IS NOT NULL));

ALTER TABLE repository_snapshots
  ADD COLUMN change_report jsonb CHECK (jsonb_typeof(change_report) = 'object');

ALTER TABLE static_artifacts
  ADD COLUMN retired_at timestamptz,
  ADD COLUMN replaces_artifact_id uuid REFERENCES static_artifacts(id) ON DELETE SET NULL,
  ADD COLUMN repository_refresh jsonb;
