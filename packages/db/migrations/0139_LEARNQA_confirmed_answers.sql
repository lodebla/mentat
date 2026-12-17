-- LEARNQA: a learner message linked to a Tutor question is a reply candidate; it is the answer (`reply_confirmed`) when the learner sent it
-- with an answer control («Rispondi», an option of the question) or when the Tutor's turn that took it gave a verdict on the question.
-- Coverage and the link of the next free message read only confirmed answers: typed help after a question is no answer.
-- Backfill: every existing learner message with a link (`reply_to_entry_id IS NOT NULL`) becomes confirmed, as it counted before; no
-- other row changes.
ALTER TABLE tutor_entries ADD COLUMN reply_confirmed boolean NOT NULL DEFAULT false;
UPDATE tutor_entries SET reply_confirmed = true WHERE reply_to_entry_id IS NOT NULL;
