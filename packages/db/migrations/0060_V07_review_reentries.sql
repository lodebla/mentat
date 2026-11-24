-- V07: the return after a significant pause. One row per return: the learner's last effective study activity it answers (so a refresh,
-- a retry, two tabs or a restart never record a second one), the reference project and node, and the plan version built for it. The
-- fact `review_reentry_recorded` goes to the reference project's log after the plan transaction; `facts_published_at` marks it done.
-- Nothing exists before this migration, so nothing is left to publish for earlier histories.
CREATE TABLE review_reentries (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  reference_activity_id uuid NOT NULL,
  reference_activity_at timestamptz NOT NULL,
  reference_project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  reference_node_id text,
  occurred_at timestamptz NOT NULL,
  plan_id uuid NOT NULL REFERENCES review_plans(id) ON DELETE CASCADE,
  plan_day date NOT NULL,
  facts_published_at timestamptz,
  UNIQUE (account_id, reference_activity_id)
);
CREATE INDEX review_reentries_account_day ON review_reentries (account_id, plan_day);
CREATE INDEX review_reentries_unpublished ON review_reentries (account_id) WHERE facts_published_at IS NULL;

-- The return's samples that no ready item served: Exercises was asked once for each, interactively; a hold or a failure is never
-- retried by the plan.
CREATE TABLE review_reentry_preparations (
  reentry_id uuid NOT NULL REFERENCES review_reentries(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  target_id text NOT NULL,
  target_revision text NOT NULL,
  level integer NOT NULL,
  work_id uuid,
  -- NULL until the request is made after the plan's transaction (or closed without work once its day has passed).
  requested_at timestamptz,
  PRIMARY KEY (reentry_id, project_id, target_id, target_revision, level)
);
-- The worker looks a completed preparation up here to know it was asked by a return (no learner command as its cause).
CREATE INDEX review_reentry_preparations_work ON review_reentry_preparations (work_id) WHERE work_id IS NOT NULL;

ALTER TABLE review_plans DROP CONSTRAINT review_plans_trigger_check;
ALTER TABLE review_plans ADD CONSTRAINT review_plans_trigger_check CHECK (trigger IN ('new_day', 'facts_changed', 'duration_changed', 'reentry'));
