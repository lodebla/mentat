-- TUTORPREP: while a project is in preparation (competenze, roadmap) the learner may write to the Tutor. The conversation is a learning
-- session of kind `preparation`, the only kind without a node: one per project, opened by the first message written in preparation and
-- closed (suspended, never resumed) when the roadmap is approved. A study or review session keeps its node.
ALTER TABLE learning_sessions ALTER COLUMN node_id DROP NOT NULL;
ALTER TABLE learning_sessions DROP CONSTRAINT learning_sessions_kind_check;
ALTER TABLE learning_sessions ADD CONSTRAINT learning_sessions_kind_check CHECK (kind IN ('study', 'review', 'preparation'));
ALTER TABLE learning_sessions ADD CONSTRAINT learning_sessions_node_by_kind_check CHECK ((node_id IS NULL) = (kind = 'preparation'));
-- The project's activation version is 0 until a node is first activated: a preparation session records the version it was opened at.
ALTER TABLE learning_sessions DROP CONSTRAINT learning_sessions_activation_version_check;
ALTER TABLE learning_sessions ADD CONSTRAINT learning_sessions_activation_version_check
  CHECK (activation_version >= CASE WHEN kind = 'preparation' THEN 0 ELSE 1 END);
CREATE UNIQUE INDEX learning_sessions_one_preparation_per_project_idx ON learning_sessions (project_id) WHERE kind = 'preparation';
