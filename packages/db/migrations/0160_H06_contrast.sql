ALTER TABLE tutor_entries DROP CONSTRAINT tutor_entries_rephrase_choice_check;
ALTER TABLE tutor_entries ADD CONSTRAINT tutor_entries_rephrase_choice_check
  CHECK (rephrase_choice IN ('shorter', 'example', 'diagram', 'detailed', 'contrast'));

ALTER TABLE tutor_entries DROP CONSTRAINT tutor_entries_worked_example;
ALTER TABLE tutor_entries ADD CONSTRAINT tutor_entries_worked_example CHECK (
  (worked_example IS NULL AND example_phase IS NULL) OR
  (worked_example IS NOT NULL AND jsonb_typeof(worked_example) = 'object' AND example_phase IS NOT NULL
   AND ((example_phase IN ('completion', 'practice', 'review')
         AND worked_example ?& ARRAY['task', 'variable', 'worked', 'completion', 'independent'] AND NOT worked_example ? 'counterexample')
     OR (example_phase IN ('contrast', 'compared')
         AND worked_example ?& ARRAY['situation', 'claim', 'caseA', 'caseB', 'rule']
         AND (worked_example->>'counterexample' IN ('A', 'B')) IS TRUE
         AND NOT worked_example ? 'task'))
   AND author = 'tutor' AND action IS NOT DISTINCT FROM 'explain' AND NOT interrupted
   AND rephrase_of IS NOT NULL AND question IS NULL AND question_outcome IS NULL
   AND feedback_question_id IS NULL AND cardinality(covered_target_ids) = 0));

-- A comparison is part of the chat log, not a teaching step or a request to rephrase one.
CREATE VIEW tutor_study_entries AS SELECT * FROM tutor_entries
  WHERE rephrase_choice IS DISTINCT FROM 'contrast' AND COALESCE(example_phase, '') NOT IN ('contrast', 'compared');

-- Retries share the learner's original request, even when the first turn produced no reply.
CREATE VIEW tutor_study_turns AS
  SELECT t.id, t.session_id, t.ordinal, t.status, t.stopped_by_learner
  FROM tutor_turns t
  WHERE NOT EXISTS (SELECT 1 FROM tutor_entries request
    WHERE request.id = t.example_entry_id AND request.rephrase_choice = 'contrast');
