-- I13: the Content level of the telemetry (§16.9).
-- One sequence orders the Content sources and the telemetry decisions: a source is covered only by decisions taken before it,
-- so a new information text, a revocation or a missing consent are never bypassed by a later consent. The rows already stored
-- take their positions first and the decisions already recorded after them: nothing produced before this migration is copied.
CREATE SEQUENCE content_source_seq;
ALTER TABLE tutor_entries ADD COLUMN content_seq bigint NOT NULL DEFAULT nextval('content_source_seq');
ALTER TABLE exercise_administrations ADD COLUMN content_seq bigint NOT NULL DEFAULT nextval('content_source_seq');
ALTER TABLE exercise_evidences ADD COLUMN content_seq bigint NOT NULL DEFAULT nextval('content_source_seq');
ALTER TABLE evidence_contestations ADD COLUMN content_seq bigint NOT NULL DEFAULT nextval('content_source_seq');
ALTER TABLE static_artifacts ADD COLUMN content_seq bigint NOT NULL DEFAULT nextval('content_source_seq');
ALTER TABLE telemetry_decisions ADD COLUMN content_seq bigint NOT NULL DEFAULT nextval('content_source_seq');
CREATE INDEX tutor_entries_content_seq_idx ON tutor_entries (content_seq);
CREATE INDEX exercise_administrations_content_seq_idx ON exercise_administrations (content_seq);
CREATE INDEX exercise_evidences_content_seq_idx ON exercise_evidences (content_seq);
CREATE INDEX evidence_contestations_content_seq_idx ON evidence_contestations (content_seq);
CREATE INDEX static_artifacts_content_seq_idx ON static_artifacts (content_seq);

-- The privacy of an import is fixed by its producer when the import is accepted: a local folder, an internal host or a token
-- make it private. Imports recorded before keep what was known of them: their token, their local origin, their private source.
ALTER TABLE repository_imports ADD COLUMN is_private boolean NOT NULL DEFAULT false;
UPDATE repository_imports i SET is_private = true
WHERE i.private OR i.url LIKE 'local:%'
   OR EXISTS (SELECT 1 FROM repository_sources s WHERE s.project_id = i.project_id AND (s.is_private OR s.private));

-- The pseudonym under which the copies of an account are sent, and the key of the pseudonyms of its conversations.
CREATE TABLE content_telemetry_subjects (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  pseudonym uuid NOT NULL UNIQUE,
  conversation_key bytea NOT NULL
);

-- Telemetry copies, distinct from the originals. A source is considered once: `record` is null when nothing of it may be sent.
-- A copy keeps the expiry of its collection (90 days) through every retry; an erased one keeps only what a deletion request needs.
CREATE TABLE content_telemetry_copies (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- An erased copy keeps no link to the erased project or session: only its id, account and expiry, for a remote deletion request.
  project_id uuid CHECK (project_id IS NOT NULL OR erased_at IS NOT NULL),
  session_id uuid,
  source_kind text NOT NULL CHECK (source_kind IN ('tutor_entry', 'exercise', 'evidence', 'contestation', 'artifact')),
  source_id uuid NOT NULL,
  source_seq bigint NOT NULL,
  category text CHECK (category IN ('answer_verdict', 'contestation', 'transcript', 'exercise', 'artifact')),
  record jsonb CHECK (record IS NULL OR jsonb_typeof(record) = 'object'),
  collected_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  sent_at timestamptz,
  erased_at timestamptz,
  UNIQUE (source_kind, source_id),
  CHECK ((record IS NULL) = (category IS NULL) OR erased_at IS NOT NULL),
  CHECK (erased_at IS NULL OR (record IS NULL AND sent_at IS NOT NULL))
);
CREATE INDEX content_telemetry_copies_pending_idx ON content_telemetry_copies (source_seq) WHERE sent_at IS NULL AND record IS NOT NULL;
CREATE INDEX content_telemetry_copies_project_idx ON content_telemetry_copies (project_id);
CREATE INDEX content_telemetry_copies_expiry_idx ON content_telemetry_copies (expires_at);
