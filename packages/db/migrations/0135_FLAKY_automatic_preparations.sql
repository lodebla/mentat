-- FLAKY: whether a preparation is automatic work (a pool slot, a missing band, the attempt after an outcome, a review re-entry) that no
-- learner's request created or took over. Its failure or hold never stops a learner's request. The queue priority does not say it: a
-- request with no learner cause (the Tutor's return after an outcome, a review re-entry) promotes or creates interactive work too.
-- Existing rows keep the classification they had (background study work without a replacement), and a review re-entry's own
-- preparation, known from `review_reentry_preparations`, is automatic as well.
ALTER TABLE exercise_preparations ADD COLUMN automatic boolean NOT NULL DEFAULT false;
UPDATE exercise_preparations p SET automatic = true
WHERE p.purpose = 'study' AND p.replaces_item_id IS NULL
  AND (p.priority = 'background' OR EXISTS (SELECT 1 FROM review_reentry_preparations r WHERE r.work_id = p.work_id));
