-- FIXV04: a plan version is marked once every project it concerns has its review_plan_versioned fact; any later read, on any later
-- day, publishes what a stop between the plan's commit and its facts left. Versions already published under the earlier rule (one fact
-- per project with a proposal) are marked; a version still missing one of those facts stays to be completed.
ALTER TABLE review_plans ADD COLUMN facts_published_at timestamptz;
UPDATE review_plans p SET facts_published_at = p.calculated_at
WHERE NOT EXISTS (
  SELECT 1 FROM reviews r
  WHERE r.plan_id = p.id AND r.mode = 'ordinary'
    AND NOT EXISTS (SELECT 1 FROM project_events e WHERE e.project_id = r.project_id AND e.event_type = 'review_plan_versioned' AND e.refs->>'planId' = r.plan_id::text)
);
CREATE INDEX review_plans_unpublished ON review_plans (account_id) WHERE facts_published_at IS NULL;
