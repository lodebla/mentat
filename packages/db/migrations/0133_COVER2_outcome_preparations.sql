-- COVER2 (D28): an evaluated outcome requests the next level once, past a failed or held preparation. That request is no learner
-- command: its technical command id is never published as the cause of the preparation's events. Existing rows were not.
ALTER TABLE exercise_preparations ADD COLUMN after_outcome boolean NOT NULL DEFAULT false;
