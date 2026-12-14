-- TUTOR12: the question or problem a Tutor message leaves to the learner, in the Tutor's own sentence (`question`), and the Tutor's
-- verdict on the learner's answer to it, written by the turn that answers that reply (`question_outcome`). The Tutor reads the questions
-- of a node the learner solved and the one still open in its chat. Tutor text, gone with its entry as the message is. No existing row
-- changes: both columns stay NULL for the messages written before.
ALTER TABLE tutor_entries ADD COLUMN question text;
ALTER TABLE tutor_entries ADD COLUMN question_outcome text CHECK (question_outcome IN ('correct', 'incorrect'));
