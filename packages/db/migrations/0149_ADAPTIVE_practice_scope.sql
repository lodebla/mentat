-- This label belongs only to the material, not to the learner's history. Losing a session must not
-- make an item eligible for grading after its solution has been revealed.
CREATE TABLE practice_only_items (
  work_id uuid PRIMARY KEY REFERENCES exercise_preparations(work_id) ON DELETE CASCADE
);
INSERT INTO practice_only_items SELECT DISTINCT work_id FROM waiting_practices WHERE status='checked';
CREATE INDEX waiting_practices_reserved ON waiting_practices(work_id) WHERE status='open';

-- A regenerated exercise can have fresh identifiers or shuffled choices. Compare
-- what is shown, within this project; do not retain another copy of the material.
CREATE FUNCTION practice_material(item jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT jsonb_build_array(
    item->'type', lower(trim(regexp_replace(item->>'prompt','[[:space:]]+',' ','g'))),
    item->'instruction', item->'codeExcerpts', item->'artifacts',
    (SELECT jsonb_agg(label ORDER BY label)
       FROM jsonb_path_query(item, '$.options[*].text') label),
    (SELECT jsonb_agg(label ORDER BY label)
       FROM jsonb_path_query(item, '$.leftItems[*].text') label),
    (SELECT jsonb_agg(label ORDER BY label)
       FROM jsonb_path_query(item, '$.rightOptions[*].text') label),
    (SELECT jsonb_agg(label ORDER BY label)
       FROM jsonb_path_query(item, '$.spaces[*].options[*].text') label)
  )
$$;
CREATE VIEW assessment_pool AS SELECT p.* FROM exercise_preparations p
  WHERE NOT EXISTS (
    SELECT 1 FROM exercise_preparations q
    WHERE q.project_id=p.project_id
      AND (EXISTS (SELECT 1 FROM practice_only_items x WHERE x.work_id=q.work_id)
        OR EXISTS (SELECT 1 FROM waiting_practices w WHERE w.work_id=q.work_id AND w.status='open'))
      AND practice_material(q.final_item)=practice_material(p.final_item)
  );

-- The administrator clock and a learner's virtual clock need not agree. Use the project's commit order.
ALTER TABLE study_target_links ADD COLUMN confirmed_seq bigint NOT NULL DEFAULT 0;
