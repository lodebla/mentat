-- The session a continuity or compaction attempt belongs to, so that its cost is read with the session's (I09). Chat summaries cover the whole project: no session.
-- It leaves with the session: the cascade of `learning_sessions` is what erase of a session already relies on.
ALTER TABLE context_summary_attempts ADD COLUMN session_id uuid REFERENCES learning_sessions(id) ON DELETE CASCADE;
CREATE INDEX context_summary_attempts_session_idx ON context_summary_attempts (session_id) WHERE session_id IS NOT NULL;
