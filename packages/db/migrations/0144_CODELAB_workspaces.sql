ALTER TABLE tutor_blocks DROP CONSTRAINT tutor_blocks_type_check;
ALTER TABLE tutor_blocks ADD CONSTRAINT tutor_blocks_type_check CHECK (type IN ('steps','compare','predict','coding'));

-- A second presentation of an exercise starts from the starter, not from another session's solution.
-- NULL draft is a reset tombstone: a tab on version zero can never overwrite a later reset.
CREATE TABLE coding_workspaces (
  block_id uuid NOT NULL REFERENCES tutor_blocks(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  draft jsonb CHECK (jsonb_typeof(draft) = 'object'),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (block_id, session_id)
);
CREATE INDEX coding_workspaces_project_idx ON coding_workspaces (project_id, session_id);
