CREATE TABLE learning_concessions (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  fact_type text NOT NULL,
  fact_key text NOT NULL,
  fact jsonb NOT NULL,
  PRIMARY KEY (project_id, fact_type, fact_key)
);

-- Earlier focus snapshots predate pedagogical projections; no access grants existed then.
UPDATE project_events
SET data = jsonb_set(data, '{focus}', '{"availability":[],"access":[]}'::jsonb || data->'focus')
WHERE jsonb_typeof(data->'focus') = 'object' AND NOT (data->'focus' ? 'availability');

UPDATE project_events
SET data = '{"availability":[],"access":[]}'::jsonb || data
WHERE event_type = 'session_switched' AND NOT (data ? 'availability');
