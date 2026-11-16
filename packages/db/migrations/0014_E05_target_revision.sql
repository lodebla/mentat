ALTER TABLE exercise_administrations DROP CONSTRAINT exercise_administrations_target_revision_check;
ALTER TABLE exercise_administrations ALTER COLUMN target_revision TYPE text USING target_revision::text;
ALTER TABLE exercise_administrations ADD CONSTRAINT exercise_administrations_target_revision_check CHECK (length(target_revision) > 0);
ALTER TABLE exercise_evidences ALTER COLUMN target_revision TYPE text USING target_revision::text;
