ALTER TABLE tutor_turns ADD COLUMN example_entry_id uuid
  REFERENCES tutor_entries(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED
  CHECK (example_entry_id IS NULL OR (activity_technique IS NULL AND teach_back_entry_id IS NULL));
CREATE INDEX tutor_turns_example ON tutor_turns(example_entry_id) WHERE example_entry_id IS NOT NULL;

ALTER TABLE tutor_entries
  ADD COLUMN worked_example jsonb,
  ADD COLUMN example_phase text,
  ADD CONSTRAINT tutor_entries_worked_example CHECK (
    (worked_example IS NULL AND example_phase IS NULL) OR
    (worked_example IS NOT NULL AND jsonb_typeof(worked_example) = 'object'
     AND example_phase IS NOT NULL AND example_phase IN ('completion', 'practice', 'review')
     AND author = 'tutor' AND action IS NOT DISTINCT FROM 'explain' AND NOT interrupted
     AND rephrase_of IS NOT NULL AND question IS NULL AND question_outcome IS NULL
     AND feedback_question_id IS NULL AND cardinality(covered_target_ids) = 0));
