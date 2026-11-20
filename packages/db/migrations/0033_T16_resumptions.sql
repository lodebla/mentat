-- A suspended session resumed by the learner: the point of the conversation where the break happened.
CREATE TABLE tutor_resumptions (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  suspended_at timestamptz NOT NULL,
  resumed_at timestamptz NOT NULL,
  UNIQUE (project_id, seq)
);
CREATE INDEX tutor_resumptions_session ON tutor_resumptions (session_id, seq);
