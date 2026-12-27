ALTER TABLE tutor_entries DROP CONSTRAINT tutor_entries_rephrase_choice_check;
ALTER TABLE tutor_entries ADD CONSTRAINT tutor_entries_rephrase_choice_check
  CHECK (rephrase_choice IN ('shorter', 'example', 'diagram', 'detailed', 'contrast', 'challenge', 'simplify'));

CREATE OR REPLACE VIEW tutor_study_turns AS
  SELECT t.id, t.session_id, t.ordinal, t.status, t.stopped_by_learner
  FROM tutor_turns t
  WHERE NOT EXISTS (SELECT 1 FROM tutor_entries request
    WHERE request.id = t.example_entry_id AND request.rephrase_choice IN ('contrast', 'challenge', 'simplify'));

CREATE OR REPLACE VIEW tutor_study_entries AS SELECT e.* FROM tutor_entries e
  WHERE CASE WHEN e.author = 'learner' THEN COALESCE(e.rephrase_choice, '') NOT IN ('contrast', 'challenge', 'simplify')
    ELSE e.rephrase_of IS NULL OR EXISTS (SELECT 1 FROM tutor_study_turns t WHERE t.id = e.turn_id AND t.session_id = e.session_id)
  END;
