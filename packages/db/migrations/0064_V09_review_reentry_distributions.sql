-- V09: where a return's residual reviews go once its samples are graded, written in the transaction that commits the grade. One version
-- per outcome that changes it (the last one counts): the days of the horizon after the day of the outcome (from that day, for a late
-- grade on a day the previous version covers), the residual reviews placed on each (the excess with no day, left in the queue beyond the
-- horizon) and the concepts whose sample failed or was partial, first in the plans of the horizon. Only the plan moves: no memory,
-- `dueAt` or evidence. The fact `review_reentry_distributed` goes to the log of each project concerned after the transaction;
-- `facts_published_at` marks it done. Nothing exists before this migration, so nothing is published afterwards for earlier returns.
CREATE TABLE review_reentry_distributions (
  id uuid PRIMARY KEY,
  reentry_id uuid NOT NULL REFERENCES review_reentries(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version >= 1),
  recorded_at timestamptz NOT NULL,
  horizon_days integer NOT NULL CHECK (horizon_days >= 1),
  first_day date NOT NULL,
  last_day date NOT NULL,
  -- [{ projectId, conceptId }]: the concepts of a failed or partial sample.
  priority_concepts jsonb NOT NULL DEFAULT '[]'::jsonb,
  facts_published_at timestamptz,
  UNIQUE (reentry_id, version)
);
CREATE INDEX review_reentry_distributions_unpublished ON review_reentry_distributions (account_id) WHERE facts_published_at IS NULL;

CREATE TABLE review_reentry_distribution_items (
  distribution_id uuid NOT NULL REFERENCES review_reentry_distributions(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  target_id text NOT NULL,
  target_revision text NOT NULL,
  concept_id text NOT NULL,
  -- NULL: beyond the horizon, in the queue.
  plan_day date,
  rank integer NOT NULL,
  estimated_seconds integer NOT NULL CHECK (estimated_seconds >= 0),
  PRIMARY KEY (distribution_id, project_id, target_id)
);
-- The cascades from a project and from a return.
CREATE INDEX review_reentry_distribution_items_project ON review_reentry_distribution_items (project_id);

-- The plan versions of the days a distribution covers name its return (`reentryEventId` of their fact).
ALTER TABLE review_plans ADD COLUMN reentry_id uuid REFERENCES review_reentries(id) ON DELETE SET NULL;
ALTER TABLE review_plans DROP CONSTRAINT review_plans_trigger_check;
CREATE INDEX review_plans_reentry ON review_plans (reentry_id) WHERE reentry_id IS NOT NULL;
ALTER TABLE review_plans ADD CONSTRAINT review_plans_trigger_check CHECK (trigger IN ('new_day', 'facts_changed', 'duration_changed', 'reentry', 'reentry_distribution'));
