-- PRETEST: a pretest question is short. A preparation requested for the pretest carries the longest estimate the generator may write
-- (one question, no numbered parts); the worker refuses a draft or a final item estimated longer. NULL: no limit (every other request).
-- The pool stays shared: a short item serves any later request too.
ALTER TABLE exercise_preparations ADD COLUMN max_duration_seconds integer CHECK (max_duration_seconds > 0);
