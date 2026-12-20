-- Independent of the authored answer: a different classification must not give the same answer a second vote.
ALTER TABLE reference_cases ADD COLUMN domain text CHECK (domain IN
 ('mathematics','science','engineering','programming','languages','humanities','social_sciences','health','other'));
