-- I14: the Quality level of the telemetry (§16.9): aggregates without texts, built by a periodic work of the worker.

-- Facts that carried no position in the sequence of the telemetry sources take one from now on. Rows already stored keep none: like the
-- Content sources before 0062, nothing produced before this migration is covered by a decision, so nothing of it is aggregated.
ALTER TABLE learning_concessions ADD COLUMN quality_seq bigint;
ALTER TABLE learning_concessions ALTER COLUMN quality_seq SET DEFAULT nextval('content_source_seq');
ALTER TABLE artifact_events ADD COLUMN quality_seq bigint;
ALTER TABLE artifact_events ALTER COLUMN quality_seq SET DEFAULT nextval('content_source_seq');
ALTER TABLE model_verifications ADD COLUMN quality_seq bigint;
ALTER TABLE model_verifications ALTER COLUMN quality_seq SET DEFAULT nextval('content_source_seq');
ALTER TABLE exercise_item_retirements ADD COLUMN quality_seq bigint;
ALTER TABLE exercise_item_retirements ALTER COLUMN quality_seq SET DEFAULT nextval('content_source_seq');

-- A project whose targets leave only under a pseudonym, for good. Its producers mark it when they record what makes it sensitive: a private
-- repository (G06 token, G07 local folder, G08 internal host), an attachment (G13), an item generated with a personal context; the Quality
-- work adds the projects it finds in doubt. Nothing ever removes a mark: removing the source afterwards does not bring the slug back.
CREATE TABLE quality_sensitive_projects (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  reason text NOT NULL CHECK (reason IN ('private_repository', 'attachment', 'personal_context', 'doubt'))
);

-- The project is read by name per table: a PL/pgSQL expression cannot name a field the row of another table lacks.
CREATE FUNCTION mark_quality_sensitive_project() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  marked uuid := (to_jsonb(NEW) ->> CASE WHEN TG_TABLE_NAME = 'projects' THEN 'id' ELSE 'project_id' END)::uuid;
BEGIN
  INSERT INTO quality_sensitive_projects (project_id, reason) VALUES (marked, TG_ARGV[0]) ON CONFLICT (project_id) DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER repository_imports_quality_sensitive AFTER INSERT OR UPDATE OF is_private, private ON repository_imports
  FOR EACH ROW WHEN (NEW.is_private OR NEW.private) EXECUTE FUNCTION mark_quality_sensitive_project('private_repository');
CREATE TRIGGER repository_sources_quality_sensitive AFTER INSERT OR UPDATE OF is_private, private ON repository_sources
  FOR EACH ROW WHEN (NEW.is_private OR NEW.private) EXECUTE FUNCTION mark_quality_sensitive_project('private_repository');
CREATE TRIGGER projects_quality_sensitive AFTER INSERT OR UPDATE OF first_attachment_at ON projects
  FOR EACH ROW WHEN (NEW.first_attachment_at IS NOT NULL) EXECUTE FUNCTION mark_quality_sensitive_project('attachment');
CREATE TRIGGER project_attachments_quality_sensitive AFTER INSERT ON project_attachments
  FOR EACH ROW EXECUTE FUNCTION mark_quality_sensitive_project('attachment');
CREATE TRIGGER exercise_preparations_quality_sensitive AFTER INSERT OR UPDATE OF provenance ON exercise_preparations
  FOR EACH ROW WHEN (NEW.provenance->>'private' = 'true') EXECUTE FUNCTION mark_quality_sensitive_project('personal_context');

INSERT INTO quality_sensitive_projects (project_id, reason)
SELECT project_id, 'private_repository' FROM repository_imports WHERE is_private OR private
UNION SELECT project_id, 'private_repository' FROM repository_sources WHERE is_private OR private
UNION SELECT id, 'attachment' FROM projects WHERE first_attachment_at IS NOT NULL
UNION SELECT project_id, 'attachment' FROM project_attachments
UNION SELECT project_id, 'personal_context' FROM exercise_preparations WHERE provenance->>'private' = 'true'
ON CONFLICT (project_id) DO NOTHING;

-- The random pseudonyms of targets and items, stable per installation: the correspondence stays in this database only. A pseudonym is
-- drawn, never derived from the slug or the item id, so nothing outside can invert it.
CREATE TABLE quality_pseudonyms (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('target', 'item')),
  local_id text NOT NULL,
  pseudonym text NOT NULL UNIQUE,
  PRIMARY KEY (project_id, kind, local_id)
);

-- One preparation per account, project and run: the aggregates of the facts it considered, with the expiry of their collection (90 days).
-- `first_seq` is the position of its oldest fact: a later decision that no longer covers it withdraws the preparation unsent. Once sent and
-- then erased, only its identifier, account and expiry remain, for a deletion request.
CREATE TABLE quality_telemetry_preparations (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  project_id uuid,
  first_seq bigint NOT NULL,
  records jsonb CHECK (records IS NULL OR jsonb_typeof(records) = 'array'),
  collected_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  sent_at timestamptz,
  erased_at timestamptz,
  CHECK (erased_at IS NULL OR (records IS NULL AND project_id IS NULL AND sent_at IS NOT NULL))
);
CREATE INDEX quality_telemetry_preparations_pending_idx ON quality_telemetry_preparations (first_seq) WHERE sent_at IS NULL;
CREATE INDEX quality_telemetry_preparations_project_idx ON quality_telemetry_preparations (project_id);
CREATE INDEX quality_telemetry_preparations_expiry_idx ON quality_telemetry_preparations (expires_at);

-- Every fact is considered once, whether or not it leaves: a preparation withdrawn for a revocation keeps its facts considered, so they
-- never leave later. Only identifiers: no content of the fact.
CREATE TABLE quality_telemetry_sources (
  source_kind text NOT NULL CHECK (source_kind IN ('evidence', 'contestation', 'rephrase', 'unlock', 'learned', 'artifact_report', 'verification', 'retirement')),
  source_id text NOT NULL,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  project_id uuid,
  preparation_id uuid REFERENCES quality_telemetry_preparations(id) ON DELETE SET NULL,
  PRIMARY KEY (source_kind, source_id)
);
CREATE INDEX quality_telemetry_sources_project_idx ON quality_telemetry_sources (project_id);
CREATE INDEX quality_telemetry_sources_preparation_idx ON quality_telemetry_sources (preparation_id);
