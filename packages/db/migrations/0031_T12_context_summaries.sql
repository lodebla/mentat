-- Summaries that stand in for the conversation in model contexts. They never replace the log (tutor_entries): they record the
-- entries and the attachments they derive from and the sequence they cover, and are not used once a source is gone.
CREATE TABLE context_summaries (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  -- compaction and continuity belong to one session; the chat summary for generators covers the whole project.
  session_id uuid REFERENCES learning_sessions(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('compaction', 'continuity', 'chat')),
  text text NOT NULL CHECK (text <> ''),
  first_seq integer NOT NULL,
  covered_seq integer NOT NULL,
  source_entry_ids uuid[] NOT NULL,
  based_on_id uuid REFERENCES context_summaries(id) ON DELETE SET NULL,
  attachment_ids uuid[] NOT NULL DEFAULT '{}',
  model_config_id text REFERENCES model_configurations(model_config_id),
  created_at timestamptz NOT NULL,
  invalidated_at timestamptz,
  invalidation_reason text CHECK (invalidation_reason IN ('source_archived', 'source_deleted')),
  CHECK ((kind = 'chat') = (session_id IS NULL)),
  CHECK (covered_seq >= first_seq),
  CHECK ((invalidated_at IS NULL) = (invalidation_reason IS NULL))
);
CREATE INDEX context_summaries_latest_idx ON context_summaries (project_id, kind, session_id, covered_seq DESC, created_at DESC) WHERE invalidated_at IS NULL;
CREATE INDEX context_summaries_attachments_idx ON context_summaries USING gin (attachment_ids) WHERE invalidated_at IS NULL;

-- Diagnostic record of each generation attempt: identifiers, timings and outcome codes only, never learner text.
CREATE TABLE context_summary_attempts (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('compaction', 'continuity', 'chat')),
  attempt_number integer NOT NULL CHECK (attempt_number >= 1),
  model_config_id text REFERENCES model_configurations(model_config_id),
  outcome text NOT NULL CHECK (outcome IN ('stored', 'discarded', 'failed', 'unavailable')),
  failure text,
  started_at timestamptz NOT NULL,
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  token_usage jsonb,
  cost_usd numeric CHECK (cost_usd IS NULL OR cost_usd >= 0),
  cost_provenance text
);
CREATE INDEX context_summary_attempts_project_idx ON context_summary_attempts (project_id, started_at);
