-- 0015_R07 meant to add the empty learning projections to stored focus snapshots, but
-- `||` and `->` share precedence, so it rewrote each focus unchanged. Databases that already
-- applied it still hold invalid snapshots: repeat the update with the operand parenthesized.
UPDATE project_events
SET data = jsonb_set(data, '{focus}', '{"availability":[],"access":[]}'::jsonb || (data->'focus'))
WHERE jsonb_typeof(data->'focus') = 'object' AND NOT (data->'focus' ? 'availability');
