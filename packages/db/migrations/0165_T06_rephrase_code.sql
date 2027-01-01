-- «Mostrami il codice» uses the original message, timestamp and reply constraints of T15.
ALTER TABLE tutor_entries
  DROP CONSTRAINT tutor_entries_rephrase_choice_check,
  ADD CONSTRAINT tutor_entries_rephrase_choice_check CHECK (rephrase_choice IN ('shorter', 'example', 'diagram', 'detailed', 'contrast', 'challenge', 'simplify', 'code'));
