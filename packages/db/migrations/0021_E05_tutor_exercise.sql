ALTER TABLE tutor_entries DROP CONSTRAINT tutor_entries_action_check;
ALTER TABLE tutor_entries ADD CONSTRAINT tutor_entries_action_check CHECK (action IN ('ask', 'explain', 'exercise'));
