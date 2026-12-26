-- The outcome on a question can change. Only the turn that judged an answer knows which question it assessed.
ALTER TABLE tutor_entries
  ADD COLUMN feedback_question_id uuid REFERENCES tutor_entries(id) ON DELETE SET NULL,
  ADD CONSTRAINT tutor_feedback_question CHECK (feedback_question_id IS NULL OR (author = 'tutor' AND feedback_question_id <> id));

CREATE INDEX tutor_entries_feedback_question ON tutor_entries(feedback_question_id) WHERE feedback_question_id IS NOT NULL;
