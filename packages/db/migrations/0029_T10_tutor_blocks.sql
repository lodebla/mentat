ALTER TABLE tutor_entries DROP CONSTRAINT tutor_entries_action_check;
ALTER TABLE tutor_entries ADD CONSTRAINT tutor_entries_action_check CHECK (action IN ('ask', 'explain', 'artifact', 'exercise'));
-- Blocks the Tutor writes itself (steps, compare): checked content, code-composed description.
CREATE TABLE tutor_blocks (
  id uuid PRIMARY KEY,
  entry_id uuid NOT NULL REFERENCES tutor_entries(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('steps','compare')),
  content jsonb NOT NULL,
  semantic_summary text NOT NULL
);
CREATE INDEX tutor_blocks_session ON tutor_blocks(session_id);
-- Learner interactions with a block. The block state is the latest event: no separate state table.
CREATE TABLE artifact_events (
  id uuid PRIMARY KEY,
  artifact_id uuid NOT NULL REFERENCES tutor_blocks(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version >= 1),
  kind text NOT NULL CHECK (kind IN ('step_reached')),
  value jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  UNIQUE (artifact_id, version)
);
-- Diagrams requested inside a step belong to that step of the block.
ALTER TABLE static_artifacts ADD COLUMN block_id uuid REFERENCES tutor_blocks(id) ON DELETE CASCADE;
ALTER TABLE static_artifacts ADD COLUMN step_index integer CHECK (step_index BETWEEN 0 AND 7);
