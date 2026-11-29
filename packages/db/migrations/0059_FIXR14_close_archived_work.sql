-- FIXR14: the projects archived before R14 kept their work open (F17 closed nothing). It is closed now as «Archivia» closes it
-- (object-lifecycle.ts invalidateWorkOfArchivedProject), without new facts: no recovery resumes it and no provider is called again.
-- Idempotent: only rows still open are touched.
CREATE TEMPORARY TABLE fixr14_archived_projects AS
SELECT p.id FROM projects p
WHERE (SELECT l.transition FROM object_lifecycle_events l
       WHERE l.project_id = p.id AND l.object_type = 'project' AND l.object_id = p.id::text
       ORDER BY l.transition_order DESC LIMIT 1) = 'archived';

WITH cancelled AS (
  UPDATE repository_imports SET status = 'cancelled', message = 'Interrotta dall’archiviazione del progetto', completed_at = now(), updated_at = now()
  WHERE project_id IN (SELECT id FROM fixr14_archived_projects) AND status IN ('accepted', 'running')
  RETURNING work_id
)
UPDATE work_items SET status = 'completed', lease_token = NULL, completed_at = now(), outcome = '{"status":"cancelled","reason":"project_archived"}'::jsonb
WHERE id IN (SELECT work_id FROM cancelled) AND status IN ('accepted', 'running');

UPDATE work_items SET status = 'failed', lease_token = NULL, completed_at = now(), outcome = '{"status":"discarded","reason":"project_archived"}'::jsonb
WHERE project_id IN (SELECT id FROM fixr14_archived_projects) AND status IN ('accepted', 'blocked', 'running');

UPDATE tutor_turns SET status = 'failed', completed_at = now()
WHERE project_id IN (SELECT id FROM fixr14_archived_projects) AND status IN ('accepted', 'running');

UPDATE exercise_clarifications SET status = 'failed', failure_reason = 'project_archived'
WHERE project_id IN (SELECT id FROM fixr14_archived_projects) AND status IN ('pending', 'running');

DROP TABLE fixr14_archived_projects;
