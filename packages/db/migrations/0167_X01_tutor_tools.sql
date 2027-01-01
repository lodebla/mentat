-- A local computation is not a source read. Keep only the host's ordered outcomes with the delivered message.
ALTER TABLE tutor_entries ADD COLUMN plugin_calls jsonb
  CHECK (plugin_calls IS NULL OR (author = 'tutor' AND NOT interrupted AND jsonb_typeof(plugin_calls) = 'array' AND jsonb_array_length(plugin_calls) > 0));

-- A view lists its columns when it is created: the same rows as in 0164, with the new column.
CREATE OR REPLACE VIEW tutor_study_entries AS SELECT e.* FROM tutor_entries e
  WHERE CASE WHEN e.author = 'learner' THEN COALESCE(e.rephrase_choice, '') NOT IN ('contrast', 'challenge', 'simplify')
    ELSE e.rephrase_of IS NULL OR EXISTS (SELECT 1 FROM tutor_study_turns t WHERE t.id = e.turn_id AND t.session_id = e.session_id)
  END;
