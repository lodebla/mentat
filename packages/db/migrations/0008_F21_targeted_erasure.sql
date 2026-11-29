CREATE TABLE deletion_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_order bigserial NOT NULL UNIQUE,
  object_type text NOT NULL CHECK (object_type IN ('project', 'session')),
  object_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  UNIQUE (object_type, object_id)
);

ALTER TABLE project_events
  ADD COLUMN support_deleted boolean NOT NULL DEFAULT false;

CREATE FUNCTION reject_erased_object_project_events() RETURNS trigger AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM deletion_events deletion
    WHERE (
      deletion.object_type = 'session'
      AND deletion.object_id = NEW.session_id
    ) OR deletion.object_id::text IN (SELECT value FROM jsonb_each_text(NEW.refs))
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The referenced object was erased.';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER project_events_erased_object_guard
  BEFORE INSERT OR UPDATE OF session_id, refs ON project_events
  FOR EACH ROW EXECUTE FUNCTION reject_erased_object_project_events();
