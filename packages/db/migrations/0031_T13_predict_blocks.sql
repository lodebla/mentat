-- `predict` is a Tutor block: the question and options are shown at once, the result only after the learner's first choice.
ALTER TABLE tutor_blocks DROP CONSTRAINT tutor_blocks_type_check;
ALTER TABLE tutor_blocks ADD CONSTRAINT tutor_blocks_type_check CHECK (type IN ('steps','compare','predict'));
-- Visual contents of the revealed result: generated and checked like any artifact, ordered inside the reveal.
ALTER TABLE static_artifacts ADD COLUMN reveal_index integer CHECK (reveal_index >= 0);
-- The chosen option is an ArtifactEvent; the database keeps the first one and refuses a second.
ALTER TABLE artifact_events DROP CONSTRAINT artifact_events_kind_check;
ALTER TABLE artifact_events ADD CONSTRAINT artifact_events_kind_check CHECK (kind IN ('step_reached','controls_set','prediction_chosen'));
CREATE UNIQUE INDEX artifact_events_one_prediction ON artifact_events(artifact_id) WHERE kind = 'prediction_chosen';
