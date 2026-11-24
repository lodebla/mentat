-- I14: the Quality level of the telemetry (§16.9): aggregates without texts, built by a periodic work of the worker.

-- Facts that carried no position in the sequence of the telemetry sources take one from now on. Rows already stored keep none, so they
-- are never covered by a decision. Evidences, contestations and «Riformula» choices have a position since 0062: those after a Quality
-- decision recorded under I13 are covered by it.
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
-- work adds the projects it finds in doubt. Nothing ever removes a mark: removing the source afterwards does not bring the slug back. No
-- foreign key: the Quality work never waits for the row of a project (a targeted erasure holds it while it waits for the account lock); the
-- erasure of the project removes its mark.
CREATE TABLE quality_sensitive_projects (
  project_id uuid PRIMARY KEY,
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

-- The random pseudonyms of the targets of sensitive projects, stable per installation: the correspondence stays in this database only. A
-- pseudonym is drawn the first time the project is sensitive, never derived from the slug, and never sent next to it. Items get a new
-- pseudonym in every report and keep none here. No foreign key, as for the marks.
CREATE TABLE quality_pseudonyms (
  project_id uuid NOT NULL,
  target_id text NOT NULL,
  pseudonym text NOT NULL UNIQUE,
  PRIMARY KEY (project_id, target_id)
);

-- One report of the instance per period: aggregates of several learners, with the expiry of their collection (90 days). Reserved while its
-- request is in flight (`sent_at` null), then sent; erased or revoked meanwhile or afterwards, only its identifier and expiry remain, for a
-- deletion request.
CREATE TABLE quality_reports (
  id uuid PRIMARY KEY,
  records jsonb CHECK (records IS NULL OR jsonb_typeof(records) = 'array'),
  learners integer NOT NULL CHECK (learners > 0),
  collected_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  sent_at timestamptz,
  erased_at timestamptz,
  CHECK (erased_at IS NULL OR records IS NULL)
);
CREATE INDEX quality_reports_expiry_idx ON quality_reports (expires_at);

-- The facts the Quality work has seen: waiting below the threshold (`pending`, at most 90 days from `first_seen_at`, then `expired`),
-- `reserved` by a report in flight, `reported`. A fact reported or expired never leaves again. A fact is marked the first time it is
-- read, with the group it counts in, so that the threshold is evaluated on every waiting fact and no reading stops behind them: `group_key`
-- is the key of its group for the kinds that name no project (unlock reason, «Riformula» choice, artifact type, role and status of a
-- verification, level, policy and band of a prediction), null for the facts of a project. Only identifiers and these keys, no content; no
-- foreign key to accounts or projects, so that nothing here waits for their rows.
CREATE TABLE quality_telemetry_sources (
  source_kind text NOT NULL CHECK (source_kind IN ('evidence', 'prediction', 'contestation', 'rephrase', 'unlock', 'learned', 'artifact_report', 'verification', 'retirement')),
  source_id text NOT NULL,
  account_id uuid NOT NULL,
  project_id uuid,
  seq bigint NOT NULL,
  group_key text,
  first_seen_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'reserved', 'reported', 'expired')),
  report_id uuid REFERENCES quality_reports(id) ON DELETE SET NULL,
  PRIMARY KEY (source_kind, source_id),
  CHECK (state <> 'reserved' OR report_id IS NOT NULL)
);
CREATE INDEX quality_telemetry_sources_project_idx ON quality_telemetry_sources (project_id);
CREATE INDEX quality_telemetry_sources_report_idx ON quality_telemetry_sources (report_id);
CREATE INDEX quality_telemetry_sources_pending_idx ON quality_telemetry_sources (source_kind, group_key, account_id, seq) WHERE state = 'pending';
