-- §15.8.20 «Mentre aspetti»: ungraded level-1 questions while the learner waits for the Tutor turn they started. A row points to the
-- immutable admitted preparation it presents and keeps no item copy, no solution, no answer and no free text: only what was shown and
-- how it ended. Ephemeral: it goes with its project, session, turn or preparation. No backfill: no existing row changes.
CREATE TABLE waiting_practices (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
  turn_id uuid NOT NULL REFERENCES tutor_turns(id) ON DELETE CASCADE,
  work_id uuid NOT NULL REFERENCES exercise_preparations(work_id) ON DELETE CASCADE,
  item_id text NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  status text NOT NULL CHECK (status IN ('open', 'checked', 'skipped', 'discarded')),
  outcome text CHECK (outcome IN ('pass', 'partial', 'fail')),
  opened_at timestamptz NOT NULL,
  closed_at timestamptz,
  CHECK ((status = 'checked') = (outcome IS NOT NULL)),
  CHECK ((status = 'open') = (closed_at IS NULL)),
  UNIQUE (session_id, ordinal)
);
-- One current question per session.
CREATE UNIQUE INDEX waiting_practices_one_open_idx ON waiting_practices (session_id) WHERE status = 'open';
CREATE INDEX waiting_practices_project_idx ON waiting_practices (project_id, session_id);
CREATE INDEX waiting_practices_turn_idx ON waiting_practices (turn_id);
CREATE INDEX waiting_practices_work_idx ON waiting_practices (work_id);
