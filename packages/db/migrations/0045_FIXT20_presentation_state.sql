-- FIXT20: the state of a block (chosen prediction, reached step) and of a chart belongs to the session that shows it.
-- Events recorded before T20 were always shown in the session of their block or artifact.
UPDATE artifact_events e SET presentation_session_id = b.session_id
FROM tutor_blocks b WHERE e.artifact_id = b.id AND e.presentation_session_id IS NULL;
UPDATE artifact_events e SET presentation_session_id = s.session_id
FROM static_artifacts s WHERE e.chart_id = s.id AND e.presentation_session_id IS NULL;
ALTER TABLE artifact_events ALTER COLUMN presentation_session_id SET NOT NULL;

-- One locked choice per presentation session, not per block: a block reused elsewhere can be predicted again.
DROP INDEX artifact_events_one_prediction;
CREATE UNIQUE INDEX artifact_events_one_prediction ON artifact_events(artifact_id, presentation_session_id) WHERE kind = 'prediction_chosen';
