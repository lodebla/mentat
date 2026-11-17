ALTER TABLE exercise_preparations ADD COLUMN priority text NOT NULL DEFAULT 'interactive' CHECK (priority IN ('interactive', 'background'));
ALTER TABLE exercise_preparations ADD COLUMN difficulty_band text CHECK (difficulty_band IN ('easy', 'intermediate', 'hard'));
ALTER TABLE exercise_preparations ADD COLUMN unlock_ordinal integer;
ALTER TABLE exercise_preparations ADD COLUMN administration_request jsonb;
CREATE UNIQUE INDEX exercise_preparations_unlock_idx ON exercise_preparations(project_id, target_id, target_revision, level, unlock_ordinal) WHERE unlock_ordinal IS NOT NULL;
