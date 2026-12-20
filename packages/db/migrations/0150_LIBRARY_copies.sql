-- LIBRARY: a reused library item is a fresh local copy in the second project, made without the generator.
-- Only a copy has no work item; it carries the fingerprint of the library material it came from. A copy never re-enters the library.
-- Existing rows are unchanged: every one has a work item and stays an original (copied_from_hash NULL).
ALTER TABLE static_artifacts
  ALTER COLUMN work_id DROP NOT NULL,
  ADD COLUMN copied_from_hash text CHECK (copied_from_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT static_artifacts_work_or_copy_check CHECK (
    (work_id IS NOT NULL AND copied_from_hash IS NULL)
    OR (work_id IS NULL AND copied_from_hash IS NOT NULL AND status = 'ready' AND attempts = 0 AND content_version = 1
        AND data_source IS NULL AND citations = '[]'::jsonb AND replaces_artifact_id IS NULL AND repository_refresh IS NULL));
ALTER TABLE tutor_blocks ADD COLUMN copied_from_hash text CHECK (copied_from_hash ~ '^[0-9a-f]{64}$');
