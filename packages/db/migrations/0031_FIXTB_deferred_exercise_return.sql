-- The return of an exercise (outcome or technical failure) starts a Tutor turn, but a session has one active turn at a time.
-- When one is still active, the return is stored here and starts as soon as that turn ends: it is never dropped, and the
-- commit of the evaluation does not depend on the free place.
CREATE TABLE tutor_deferred_returns (
  trigger_key text PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
  exercise_id uuid NOT NULL REFERENCES exercise_administrations(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL
);
CREATE INDEX tutor_deferred_returns_session_idx ON tutor_deferred_returns (session_id, created_at);
