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

-- What a turn read is decided when the turn records it, not when its copies are prepared: an erasure rewrites the reads of other
-- turns (history labels, confirmed reads, attachment citations) but never widens what may leave. Any removal from those marks
-- excludes the turn from Content for good; in doubt nothing of it is sent.
ALTER TABLE tutor_turns ADD COLUMN content_excluded boolean NOT NULL DEFAULT false;
CREATE FUNCTION exclude_turn_from_content() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'tutor_turns' THEN
    IF NOT (NEW.read_sources @> OLD.read_sources AND NEW.confirmed_reads @> OLD.confirmed_reads) THEN
      NEW.content_excluded := true;
    END IF;
    RETURN NEW;
  END IF;
  IF NOT (NEW.citations @> OLD.citations) THEN
    IF TG_TABLE_NAME = 'tutor_entries' THEN
      UPDATE tutor_turns SET content_excluded = true WHERE id = NEW.turn_id;
    ELSE
      UPDATE tutor_turns SET content_excluded = true WHERE id = (SELECT e.turn_id FROM tutor_entries e WHERE e.id = NEW.entry_id);
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tutor_turns_exclude_from_content BEFORE UPDATE OF read_sources, confirmed_reads ON tutor_turns
  FOR EACH ROW EXECUTE FUNCTION exclude_turn_from_content();
CREATE TRIGGER tutor_entries_exclude_from_content AFTER UPDATE OF citations ON tutor_entries
  FOR EACH ROW EXECUTE FUNCTION exclude_turn_from_content();
CREATE TRIGGER static_artifacts_exclude_from_content AFTER UPDATE OF citations ON static_artifacts
  FOR EACH ROW EXECUTE FUNCTION exclude_turn_from_content();

-- The pseudonym under which the copies of an account are sent, and the key of the pseudonyms of its conversations.
CREATE TABLE content_telemetry_subjects (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  pseudonym uuid NOT NULL UNIQUE,
  conversation_key bytea NOT NULL
);

-- Telemetry copies, distinct from the originals. A source is considered once: `record` is null when nothing of it may be sent.
-- A copy keeps the expiry of its collection (90 days) through every retry. `attempted_at` is set, under the account lock, before a
-- copy is handed to the collector: from then on an erasure keeps a reference to it (id, account, expiry) for a remote deletion
-- request, with no link to the source, its project, session or category; the reference goes at the expiry.
CREATE TABLE content_telemetry_copies (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  project_id uuid CHECK (project_id IS NOT NULL OR erased_at IS NOT NULL),
  session_id uuid,
  source_kind text NOT NULL CHECK (source_kind IN ('tutor_entry', 'exercise', 'evidence', 'contestation', 'artifact')),
  source_id uuid CHECK (source_id IS NOT NULL OR erased_at IS NOT NULL),
  source_seq bigint NOT NULL,
  category text CHECK (category IN ('answer_verdict', 'contestation', 'transcript', 'exercise', 'artifact')),
  record jsonb CHECK (record IS NULL OR jsonb_typeof(record) = 'object'),
  collected_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  attempted_at timestamptz,
  sent_at timestamptz,
  erased_at timestamptz,
  UNIQUE (source_kind, source_id),
  CHECK ((record IS NULL) = (category IS NULL)),
  CHECK (sent_at IS NULL OR attempted_at IS NOT NULL),
  CHECK (erased_at IS NULL OR (record IS NULL AND source_id IS NULL AND project_id IS NULL AND session_id IS NULL AND attempted_at IS NOT NULL))
);
CREATE INDEX content_telemetry_copies_pending_idx ON content_telemetry_copies (source_seq) WHERE sent_at IS NULL AND record IS NOT NULL;
CREATE INDEX content_telemetry_copies_project_idx ON content_telemetry_copies (project_id);
CREATE INDEX content_telemetry_copies_expiry_idx ON content_telemetry_copies (expires_at);
