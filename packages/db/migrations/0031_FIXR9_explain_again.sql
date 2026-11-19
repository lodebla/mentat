-- «Spiegami di nuovo questo» travels with the learner message that chose it: the Tutor turn that answers
-- that message may only explain. The intent holds target identity, never learner content.
ALTER TABLE tutor_entries ADD COLUMN explain_again jsonb;
