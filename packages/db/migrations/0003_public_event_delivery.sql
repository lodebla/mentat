ALTER TABLE project_events
  ADD COLUMN schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version >= 1),
  ADD COLUMN session_id uuid,
  ADD COLUMN refs jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN recorded_at timestamptz NOT NULL DEFAULT clock_timestamp();

ALTER TABLE project_events ALTER COLUMN caused_by DROP NOT NULL;

UPDATE project_events
SET refs = jsonb_build_object('projectId', project_id::text)
WHERE refs = '{}'::jsonb;

UPDATE commands
SET receipt = receipt || jsonb_build_object('refs', jsonb_build_object('projectId', project_id::text))
WHERE command_type = 'create_project' AND (NOT (receipt ? 'refs') OR receipt->'refs' = '{}'::jsonb);

ALTER TABLE project_events ALTER COLUMN refs DROP DEFAULT;
ALTER TABLE project_events ADD CONSTRAINT project_events_refs_non_empty_check CHECK (jsonb_typeof(refs) = 'object' AND refs <> '{}'::jsonb);

CREATE TABLE project_event_deliveries (
  project_id uuid NOT NULL,
  seq integer NOT NULL,
  event_id uuid NOT NULL,
  event_type text NOT NULL,
  refs jsonb NOT NULL,
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (project_id, seq),
  FOREIGN KEY (project_id, seq) REFERENCES project_events(project_id, seq) ON DELETE CASCADE,
  CONSTRAINT project_event_deliveries_event_id_unique UNIQUE (event_id)
);
CREATE INDEX project_event_deliveries_retention_idx ON project_event_deliveries (recorded_at);

INSERT INTO project_event_deliveries (project_id, seq, event_id, event_type, refs, recorded_at)
SELECT project_id, seq, event_id, event_type, refs, recorded_at
FROM project_events;

CREATE FUNCTION index_project_event_for_delivery() RETURNS trigger AS $$
BEGIN
  INSERT INTO project_event_deliveries (project_id, seq, event_id, event_type, refs, recorded_at)
  VALUES (NEW.project_id, NEW.seq, NEW.event_id, NEW.event_type, NEW.refs, NEW.recorded_at);
  PERFORM pg_notify('mentat_project_events', NEW.project_id::text);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER project_events_delivery_index
AFTER INSERT ON project_events
FOR EACH ROW EXECUTE FUNCTION index_project_event_for_delivery();
