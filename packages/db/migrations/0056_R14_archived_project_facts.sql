-- R14: an archived project records no new fact, whoever writes it (command, worker, late provider answer, redelivered job).
-- Only the archive itself and the removals that stay distinct from it (targeted erasure, attachment erasure, credential
-- disconnection with the import it cancels) may still append. The key-share lock waits for an archive in progress, so the
-- lifecycle read below sees it once committed. SQLSTATE MRA01 lets callers recognise the discarded late result.
CREATE FUNCTION refuse_fact_on_archived_project() RETURNS trigger AS $$
BEGIN
  IF NEW.event_type IN (
    'project_archived', 'project_support_deleted', 'session_support_deleted', 'attachment_deleted',
    'repository_credential_disconnected', 'repository_import_cancelled'
  ) THEN
    RETURN NEW;
  END IF;
  PERFORM 1 FROM projects WHERE id = NEW.project_id FOR KEY SHARE;
  IF COALESCE((
    SELECT transition FROM object_lifecycle_events
    WHERE project_id = NEW.project_id AND object_type = 'project' AND object_id = NEW.project_id::text
    ORDER BY transition_order DESC LIMIT 1
  ), 'restored') = 'archived' THEN
    RAISE EXCEPTION 'project % is archived: % discarded', NEW.project_id, NEW.event_type USING ERRCODE = 'MRA01';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER project_events_refuse_archived
BEFORE INSERT ON project_events
FOR EACH ROW EXECUTE FUNCTION refuse_fact_on_archived_project();
