-- V04: the quick session and the voluntary continuation are review sessions of their own, apart from the day's plan.
-- Only the ordinary review takes a share of the plan and one place per project and day; the others take no part of the budget.
ALTER TABLE reviews ADD COLUMN mode text NOT NULL DEFAULT 'ordinary' CHECK (mode IN ('ordinary', 'quick', 'voluntary'));
-- The time the session was given when it started; null for a review started before V04 (the plan's budget then applies).
ALTER TABLE reviews ADD COLUMN budget_seconds integer CHECK (budget_seconds >= 0);
ALTER TABLE reviews ADD COLUMN budget_exceeded boolean NOT NULL DEFAULT false;
ALTER TABLE reviews ADD COLUMN parent_review_id uuid REFERENCES reviews(id) ON DELETE SET NULL;

DROP INDEX reviews_plan_project_unique;
CREATE UNIQUE INDEX reviews_plan_project_unique ON reviews (plan_id, project_id) WHERE mode = 'ordinary';
DROP INDEX reviews_one_taken_per_project_day;
CREATE UNIQUE INDEX reviews_one_taken_per_project_day ON reviews (project_id, plan_day) WHERE mode = 'ordinary' AND status IN ('started', 'completed');
-- One continuation per review session: repeating «Ripassa ancora» never makes a second one.
CREATE UNIQUE INDEX reviews_one_continuation_per_parent ON reviews (parent_review_id) WHERE mode = 'voluntary';
