-- FIXI03: a direct test-out (`administer_exercise` with `testOut`) has no assessment run, yet what it shows was already known, as in a
-- test-out run. The administration keeps that provenance; the personal reading (I03) reads it.
ALTER TABLE exercise_administrations ADD COLUMN test_out boolean NOT NULL DEFAULT false;
