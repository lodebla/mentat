-- FIXV06: the last study activity of a history written before V06 is read from the learner's answered administrations.
CREATE INDEX exercise_administrations_account_answered_idx
  ON exercise_administrations (account_id)
  WHERE answer_event_id IS NOT NULL;
