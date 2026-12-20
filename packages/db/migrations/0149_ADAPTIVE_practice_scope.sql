-- This label belongs only to the material, not to the learner's history. Losing a session must not
-- make an item eligible for grading after its solution has been revealed.
CREATE TABLE practice_only_items (
  work_id uuid PRIMARY KEY REFERENCES exercise_preparations(work_id) ON DELETE CASCADE
);
INSERT INTO practice_only_items SELECT DISTINCT work_id FROM waiting_practices WHERE status='checked';
CREATE INDEX waiting_practices_reserved ON waiting_practices(work_id) WHERE status='open';
CREATE VIEW assessment_pool AS SELECT p.* FROM exercise_preparations p
  WHERE NOT EXISTS (SELECT 1 FROM practice_only_items x WHERE x.work_id=p.work_id)
    AND NOT EXISTS (SELECT 1 FROM waiting_practices w WHERE w.work_id=p.work_id AND w.status='open');

-- The administrator clock and a learner's virtual clock need not agree. Use the project's commit order.
ALTER TABLE study_target_links ADD COLUMN confirmed_seq bigint NOT NULL DEFAULT 0;
