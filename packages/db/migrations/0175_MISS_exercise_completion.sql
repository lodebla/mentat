-- An administration that asks again only for the points its last answer missed: the source administration, the criteria kept and the words
-- of the question asking for the others. Never the learner's text, which stays in the source.
ALTER TABLE exercise_administrations ADD COLUMN completes jsonb;
