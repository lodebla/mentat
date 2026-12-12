-- PRETEST: the pretest asks one short experience question (a probe) per concept, prepared for the pretest only. `purpose` marks a
-- preparation, and the pool item it admits, as an ordinary item (`study`) or a probe: the pretest serves only probes and nothing else
-- serves them. Existing rows stay ordinary items: an item prepared for an earlier pretest is no longer served by the pretest.
ALTER TABLE exercise_preparations ADD COLUMN purpose text NOT NULL DEFAULT 'study' CHECK (purpose IN ('study', 'pretest_probe'));

-- A pretest counts its answers against the limit it started with. A run before PRETEST ran under the fixed limit of 15.
ALTER TABLE assessment_runs ADD COLUMN question_limit integer;
UPDATE assessment_runs SET question_limit = 15 WHERE kind = 'pretest';
ALTER TABLE assessment_runs ADD CONSTRAINT assessment_runs_question_limit
  CHECK ((kind = 'pretest') = (question_limit IS NOT NULL) AND (question_limit IS NULL OR question_limit >= 0));

-- Cutover: a pretest still running asked two questions a node; it ends as stopped, with its answers and the orientation they give.
UPDATE assessment_runs SET status = 'concluded', concluded_at = now(), conclusion_reason = 'stopped' WHERE kind = 'pretest' AND status = 'running';

-- A pretest answer is a hint: it orients its concept and grants nothing. Grants recorded from pretest evidence are withdrawn unless the
-- learner has independent support for them.
CREATE TEMPORARY TABLE pretest_evidence AS
SELECT e.id::text AS id, e.project_id FROM exercise_evidences e
JOIN exercise_administrations a ON a.id = e.exercise_id JOIN assessment_runs r ON r.id = a.assessment_run_id
WHERE r.kind = 'pretest';

-- A learned target granted on a pretest pass keeps its grant when the learner has a valid pass outside the pretest on the grant's own
-- revision, at the level that revision requires: the grant is bound to the earliest such pass, and the node milestones that cited the
-- pretest pass follow it.
CREATE TEMPORARY TABLE pretest_rebound_learned AS
SELECT c.project_id, c.fact_key, c.fact->>'evidenceId' AS old_evidence_id, s.id::text AS new_evidence_id, s.level, s.answered_at, s.sequence
FROM learning_concessions c
JOIN pretest_evidence p ON p.id = c.fact->>'evidenceId' AND p.project_id = c.project_id
CROSS JOIN LATERAL (
  SELECT e.id, (a.item->>'level')::int AS level, e.answered_at, COALESCE(w.completed_seq, 0)::int AS sequence
  FROM exercise_evidences e JOIN exercise_administrations a ON a.id = e.exercise_id
  LEFT JOIN assessment_runs r ON r.id = a.assessment_run_id
  LEFT JOIN exercise_evaluation_runs er ON er.id = e.evaluation_run_id LEFT JOIN work_items w ON w.id = er.work_id
  WHERE e.project_id = c.project_id AND e.target_id = c.fact->>'targetId' AND e.target_revision = c.fact->>'targetRevision' AND r.kind IS DISTINCT FROM 'pretest'
    AND e.outcome = 'pass' AND a.answer->>'kind' IS DISTINCT FROM 'dont_know'
    AND NOT (COALESCE(e.detail->'flags', '[]'::jsonb) ?| ARRAY['empty', 'off_topic'])
    AND NOT e.after_clarification AND (a.item->>'level')::int >= (c.fact->>'requiredLevel')::int
    AND NOT EXISTS (SELECT 1 FROM evidence_contestations x WHERE x.evidence_id = e.id)
  ORDER BY e.answered_at, e.id LIMIT 1
) s
WHERE c.fact_type = 'TargetLearned';

UPDATE learning_concessions c
SET fact = c.fact || jsonb_build_object('evidenceId', b.new_evidence_id, 'level', b.level,
  'answeredAt', to_char(b.answered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'support', jsonb_build_object('evidenceId', b.new_evidence_id, 'sequence', b.sequence))
FROM pretest_rebound_learned b
WHERE c.project_id = b.project_id AND c.fact_type = 'TargetLearned' AND c.fact_key = b.fact_key;

UPDATE learning_concessions c
SET fact = jsonb_set(c.fact, '{support,targetLearnedEvidenceIds}', (
  SELECT jsonb_agg(COALESCE(b.new_evidence_id, s.evidence_id) ORDER BY s.position)
  FROM jsonb_array_elements_text(c.fact->'support'->'targetLearnedEvidenceIds') WITH ORDINALITY s(evidence_id, position)
  LEFT JOIN pretest_rebound_learned b ON b.project_id = c.project_id AND b.old_evidence_id = s.evidence_id))
WHERE c.fact_type = 'ConceptLearned'
  AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(c.fact->'support'->'targetLearnedEvidenceIds') s(evidence_id)
              JOIN pretest_rebound_learned b ON b.project_id = c.project_id AND b.old_evidence_id = s.evidence_id);

-- Without independent support the grant goes: a learned target still bound to a pretest answer, the node milestone that cites one, and
-- the first start and first attempt of a target taken from one (the reading grants them again from the first answer outside the pretest).
-- An access the learner already used (AccessGranted, with the RelaxedUnlock it recorded) stays: an opened node is never closed again.
DELETE FROM learning_concessions c USING pretest_evidence p
WHERE c.project_id = p.project_id AND c.fact_type = 'TargetLearned' AND c.fact->>'evidenceId' = p.id;
DELETE FROM learning_concessions c
WHERE c.fact_type = 'ConceptLearned'
  AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(c.fact->'support'->'targetLearnedEvidenceIds') s(evidence_id)
              JOIN pretest_evidence p ON p.id = s.evidence_id AND p.project_id = c.project_id);
DELETE FROM learning_concessions c USING pretest_evidence p
WHERE c.project_id = p.project_id AND c.fact_type IN ('TargetStarted', 'TargetAttempted') AND c.fact->>'firstEvidenceId' = p.id;

-- The published learning state of those projects is read again from the grants: the next reading computes it, the next evaluation writes it.
DELETE FROM project_learning_cache WHERE project_id IN (SELECT project_id FROM pretest_evidence);

DROP TABLE pretest_rebound_learned;
DROP TABLE pretest_evidence;
