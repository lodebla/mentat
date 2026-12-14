-- TUTOR12: the question or problem a Tutor message leaves to the learner, in the Tutor's own sentence (`question`), the node the question
-- is on (`question_node_id`, the node its action names: a recall question of a resumption is on another node than the section its entry
-- belongs to, D14), and the Tutor's verdict on the learner's answer to it, written by the turn that takes that answer (`question_outcome`).
-- The Tutor reads the questions of a node the learner solved and the one still open in its chat. Tutor text, gone with its entry as the
-- message is. No existing row changes: the three columns stay NULL for the messages written before.
ALTER TABLE tutor_entries ADD COLUMN question text;
ALTER TABLE tutor_entries ADD COLUMN question_node_id text;
ALTER TABLE tutor_entries ADD COLUMN question_outcome text CHECK (question_outcome IN ('correct', 'incorrect'));
