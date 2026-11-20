-- The continuity summary of a suspended session is owed from the moment the change commits. The request outlives a crash of the process that
-- would have written it: the next one to need the summary (the Tutor that resumes the session) writes it, and a request that could not be
-- satisfied is closed with its failed attempts recorded in context_summary_attempts.
CREATE TABLE continuity_summary_requests (
  session_id uuid PRIMARY KEY REFERENCES learning_sessions(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  requested_at timestamptz NOT NULL
);
