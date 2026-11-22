-- V03: the learner's daily review plan, one budget for every project, and the review sessions it starts.

-- «Durata preferita delle review»: absent until the learner chooses one; the instance default applies meanwhile.
CREATE TABLE learner_review_preferences (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  duration_minutes integer NOT NULL CHECK (duration_minutes BETWEEN 1 AND 240),
  updated_at timestamptz NOT NULL
);

-- Commands of the learner that belong to no project: one receipt per account and commandId, replayed on retry.
CREATE TABLE learner_commands (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  command_id uuid NOT NULL,
  command_type text NOT NULL,
  payload jsonb NOT NULL,
  receipt jsonb NOT NULL,
  completed_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, command_id)
);

-- One row per recalculation that changed the plan. `need` keeps every target that needed a review when it was computed, proposed or
-- left in the queue, for the metrics; the ordinary view never shows it.
CREATE TABLE review_plans (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version >= 1),
  plan_day date NOT NULL,
  time_zone text NOT NULL,
  calculated_at timestamptz NOT NULL,
  budget_seconds integer NOT NULL CHECK (budget_seconds >= 0),
  available_seconds integer NOT NULL CHECK (available_seconds >= 0),
  rules_version text NOT NULL,
  trigger text NOT NULL CHECK (trigger IN ('new_day', 'facts_changed', 'duration_changed')),
  need jsonb NOT NULL CHECK (jsonb_typeof(need) = 'array'),
  UNIQUE (account_id, version)
);

-- The share of a plan version for one project. A proposal not started is superseded by the next version of the same day; a started or
-- completed review keeps its items, and no row of an earlier day is ever rewritten. `position` counts the planned items reached.
CREATE TABLE reviews (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  plan_id uuid NOT NULL REFERENCES review_plans(id) ON DELETE CASCADE,
  plan_day date NOT NULL,
  rank integer NOT NULL CHECK (rank >= 0),
  status text NOT NULL CHECK (status IN ('proposed', 'started', 'completed', 'superseded')),
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array'),
  estimated_seconds integer NOT NULL CHECK (estimated_seconds >= 0),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  position integer NOT NULL DEFAULT 0 CHECK (position >= 0),
  session_id uuid REFERENCES learning_sessions(id) ON DELETE SET NULL,
  interrupted_session_id uuid REFERENCES learning_sessions(id) ON DELETE SET NULL,
  reservation_id uuid REFERENCES review_budget_reservations(id) ON DELETE SET NULL,
  started_at timestamptz,
  completed_at timestamptz,
  end_reason text CHECK (end_reason IN ('plan_completed', 'no_item_fits')),
  CHECK ((status = 'completed') = (end_reason IS NOT NULL))
);
CREATE UNIQUE INDEX reviews_plan_project_unique ON reviews (plan_id, project_id);
CREATE UNIQUE INDEX reviews_one_taken_per_project_day ON reviews (project_id, plan_day) WHERE status IN ('started', 'completed');
CREATE INDEX reviews_account_day_idx ON reviews (account_id, plan_day);
CREATE INDEX reviews_session_idx ON reviews (session_id);

-- A review session is a learning session of its own kind: one active session per project, the same atomic switch.
ALTER TABLE learning_sessions ADD COLUMN kind text NOT NULL DEFAULT 'study' CHECK (kind IN ('study', 'review'));
