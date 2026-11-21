-- FIXE19: a selection that ends in a block (a persistent error, no new item, an unavailable verification, a missing history item) leaves
-- no administration to hold its decision. The decision is kept here as a fact of its own, with the Tutor turn that asked for the exercise.
-- It holds the audit fields only (never an item or the observed Elo); the quote and the evidence it names go with the session that wrote them.
CREATE TABLE exercise_selection_blocks (
  id uuid PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id uuid REFERENCES learning_sessions(id) ON DELETE CASCADE,
  tutor_turn_id uuid REFERENCES tutor_turns(id) ON DELETE CASCADE,
  target_id text NOT NULL,
  target_revision text NOT NULL,
  level integer NOT NULL CHECK (level BETWEEN 1 AND 3),
  reason text NOT NULL CHECK (reason IN ('persistent_error', 'history_item_missing', 'no_new_item', 'verification_unavailable')),
  decision jsonb NOT NULL,
  decided_at timestamptz NOT NULL
);
CREATE INDEX exercise_selection_blocks_project_idx ON exercise_selection_blocks (project_id, seq);
-- A turn that is refused the same exercise again (the Tutor insists) leaves one fact per reason, not one per attempt.
CREATE UNIQUE INDEX exercise_selection_blocks_turn_idx ON exercise_selection_blocks (tutor_turn_id, target_id, target_revision, level, reason) WHERE tutor_turn_id IS NOT NULL;
