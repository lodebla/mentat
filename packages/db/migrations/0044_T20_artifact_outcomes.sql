CREATE TABLE tutor_artifact_reuses (
  entry_id uuid PRIMARY KEY REFERENCES tutor_entries(id) ON DELETE CASCADE,
  static_id uuid REFERENCES static_artifacts(id) ON DELETE CASCADE,
  block_id uuid REFERENCES tutor_blocks(id) ON DELETE CASCADE,
  CHECK (num_nonnulls(static_id, block_id) = 1)
);
CREATE INDEX tutor_artifact_reuses_static ON tutor_artifact_reuses(static_id) WHERE static_id IS NOT NULL;
CREATE INDEX tutor_artifact_reuses_block ON tutor_artifact_reuses(block_id) WHERE block_id IS NOT NULL;

ALTER TABLE artifact_events DROP CONSTRAINT artifact_events_kind_check;
ALTER TABLE artifact_events ADD CONSTRAINT artifact_events_kind_check CHECK (
  kind IN ('step_reached', 'controls_set', 'prediction_chosen', 'displayed', 'browser_failure', 'report')
);
ALTER TABLE artifact_events ADD COLUMN content_version integer NOT NULL DEFAULT 1 CHECK (content_version >= 1);
ALTER TABLE artifact_events ADD COLUMN presentation_session_id uuid REFERENCES learning_sessions(id) ON DELETE CASCADE;
ALTER TABLE artifact_events ADD COLUMN display_state text CHECK (display_state IN ('displayed', 'not_displayed'));
UPDATE artifact_events SET display_state='displayed';
ALTER TABLE artifact_events ALTER COLUMN display_state SET NOT NULL;
ALTER TABLE artifact_events ALTER COLUMN display_state SET DEFAULT 'displayed';
CREATE INDEX artifact_events_presentation ON artifact_events(presentation_session_id, created_at) WHERE presentation_session_id IS NOT NULL;
