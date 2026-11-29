ALTER TABLE exercise_administrations ADD COLUMN target_statement text;

-- Recover only an exact revision match; an unavailable historical target must fail closed.
UPDATE exercise_administrations a
SET target_statement = target->>'statement'
FROM project_roadmaps r, jsonb_array_elements(r.proposal->'targets') target
WHERE r.project_id = a.project_id AND r.status = 'approved'
  AND target->>'id' = a.target_id AND target->>'revision' = a.target_revision;
