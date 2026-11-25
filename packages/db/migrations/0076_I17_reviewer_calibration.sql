-- I17: the calibration of the Reviewer is read from the approved verifications that ran the reference set (I15). Each result keeps the
-- versions it was measured with: the set (`reference_set_id`, pinned at acceptance), the model configuration (`model_config_id`) and,
-- new here, the Reviewer prompt version the worker ran it with. `completion_seq` orders the concluded verifications (the clock alone
-- cannot: two verifications may conclude at the same instant).
ALTER TABLE model_verifications ADD COLUMN reviewer_prompt_version text
  CHECK (reviewer_prompt_version IS NULL OR length(reviewer_prompt_version) BETWEEN 1 AND 120);
ALTER TABLE model_verifications ADD COLUMN completion_seq bigint;
CREATE SEQUENCE model_verifications_completion_seq OWNED BY model_verifications.completion_seq;

-- Verifications before I17: every Reviewer verification that could run a reference set ran with `reviewer-prompt-v2` (the constant
-- since E09, before I15); the concluded ones are ordered by completion, then acceptance.
UPDATE model_verifications SET reviewer_prompt_version = 'reviewer-prompt-v2' WHERE role = 'reviewer' AND started_at IS NOT NULL;
UPDATE model_verifications v SET completion_seq = ordered.seq
FROM (SELECT id, row_number() OVER (ORDER BY completed_at, accepted_at, id) AS seq FROM model_verifications WHERE completed_at IS NOT NULL) ordered
WHERE v.id = ordered.id;
SELECT setval('model_verifications_completion_seq', COALESCE((SELECT max(completion_seq) FROM model_verifications), 0) + 1, false);

CREATE UNIQUE INDEX model_verifications_completion_seq_idx ON model_verifications (completion_seq);
-- The calibration history: the latest concluded Reviewer verifications with a reference set.
CREATE INDEX model_verifications_reviewer_calibration_idx ON model_verifications (completion_seq DESC)
  WHERE role = 'reviewer' AND reference_set_id IS NOT NULL AND completion_seq IS NOT NULL;
