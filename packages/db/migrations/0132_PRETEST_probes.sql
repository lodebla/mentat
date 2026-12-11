-- PRETEST: the pretest asks one short experience question (a probe) per concept, prepared for the pretest only. `purpose` marks a
-- preparation, and the pool item it admits, as an ordinary item (`study`) or a probe: the pretest serves only probes and nothing else
-- serves them. Existing rows stay ordinary items: an item prepared for an earlier pretest is no longer served by the pretest.
ALTER TABLE exercise_preparations ADD COLUMN purpose text NOT NULL DEFAULT 'study' CHECK (purpose IN ('study', 'pretest_probe'));

-- A pretest answer is a hint, never a proof: a learned milestone granted on the pass of a pretest question is withdrawn, with the node
-- milestone it supported. The reading grants them again from a qualifying pass outside the pretest, when there is one.
DELETE FROM learning_concessions c
WHERE c.fact_type = 'TargetLearned'
  AND EXISTS (SELECT 1 FROM exercise_evidences e JOIN exercise_administrations a ON a.id = e.exercise_id JOIN assessment_runs r ON r.id = a.assessment_run_id
              WHERE r.kind = 'pretest' AND e.id::text = c.fact->>'evidenceId');
DELETE FROM learning_concessions c
WHERE c.fact_type = 'ConceptLearned'
  AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(c.fact->'support'->'targetLearnedEvidenceIds') s(evidence_id)
              JOIN exercise_evidences e ON e.id::text = s.evidence_id
              JOIN exercise_administrations a ON a.id = e.exercise_id JOIN assessment_runs r ON r.id = a.assessment_run_id
              WHERE r.kind = 'pretest');
