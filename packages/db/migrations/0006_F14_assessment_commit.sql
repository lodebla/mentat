-- Transactional contracts for evaluative work: one immutable answer per administration, a metadata
-- barrier before the work is enabled, lease tokens, one evidence per administration, and a budget
-- ledger coordinated per learner and day.

CREATE TABLE exercise_administrations (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item jsonb NOT NULL,
  target_id text NOT NULL,
  target_revision integer NOT NULL CHECK (target_revision >= 1),
  snapshot_id text,
  shown_at timestamptz NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  evaluation_status text NOT NULL DEFAULT 'awaiting_answer'
    CHECK (evaluation_status IN ('awaiting_answer', 'pending', 'evaluated', 'error')),
  failure_reason text,
  answer jsonb,
  answered_at timestamptz,
  answer_event_id uuid,
  difficulty_status text NOT NULL DEFAULT 'pending' CHECK (difficulty_status IN ('pending', 'recorded', 'skipped')),
  perceived_difficulty text CHECK (perceived_difficulty IN ('easy', 'effortful', 'very_hard')),
  difficulty_skip_reason text CHECK (difficulty_skip_reason IN ('cannot_say', 'dont_know')),
  difficulty_reported_at timestamptz,
  CHECK ((evaluation_status = 'awaiting_answer') = (answer IS NULL)),
  CHECK (answer IS NULL OR (answered_at IS NOT NULL AND answer_event_id IS NOT NULL)),
  CHECK (
    (difficulty_status = 'pending' AND perceived_difficulty IS NULL AND difficulty_skip_reason IS NULL AND difficulty_reported_at IS NULL) OR
    (difficulty_status = 'recorded' AND perceived_difficulty IS NOT NULL AND difficulty_skip_reason IS NULL AND difficulty_reported_at IS NOT NULL) OR
    (difficulty_status = 'skipped' AND perceived_difficulty IS NULL AND difficulty_skip_reason IS NOT NULL AND difficulty_reported_at IS NOT NULL)
  ),
  CHECK (difficulty_status = 'pending' OR answer IS NOT NULL)
);
CREATE INDEX exercise_administrations_project_idx ON exercise_administrations (project_id);

CREATE FUNCTION exercise_administration_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.item IS DISTINCT FROM OLD.item
     OR NEW.target_id IS DISTINCT FROM OLD.target_id
     OR NEW.target_revision IS DISTINCT FROM OLD.target_revision
     OR NEW.snapshot_id IS DISTINCT FROM OLD.snapshot_id
     OR NEW.shown_at IS DISTINCT FROM OLD.shown_at THEN
    RAISE EXCEPTION 'administered exercise content is immutable';
  END IF;
  IF OLD.answer IS NOT NULL AND (
       NEW.answer IS DISTINCT FROM OLD.answer
       OR NEW.answered_at IS DISTINCT FROM OLD.answered_at
       OR NEW.answer_event_id IS DISTINCT FROM OLD.answer_event_id) THEN
    RAISE EXCEPTION 'the submitted answer is immutable';
  END IF;
  IF OLD.difficulty_status <> 'pending' AND (
       NEW.difficulty_status IS DISTINCT FROM OLD.difficulty_status
       OR NEW.perceived_difficulty IS DISTINCT FROM OLD.perceived_difficulty
       OR NEW.difficulty_skip_reason IS DISTINCT FROM OLD.difficulty_skip_reason
       OR NEW.difficulty_reported_at IS DISTINCT FROM OLD.difficulty_reported_at) THEN
    RAISE EXCEPTION 'closed difficulty metadata is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER exercise_administrations_immutable
BEFORE UPDATE ON exercise_administrations
FOR EACH ROW EXECUTE FUNCTION exercise_administration_immutable();

ALTER TABLE commands ALTER COLUMN work_id DROP NOT NULL;

ALTER TABLE work_items
  DROP CONSTRAINT work_items_status_check,
  ADD CONSTRAINT work_items_status_check CHECK (status IN ('accepted', 'blocked', 'running', 'completed', 'failed')),
  ADD COLUMN exercise_id uuid REFERENCES exercise_administrations(id) ON DELETE CASCADE,
  ADD COLUMN cycle_id uuid,
  ADD COLUMN lease_token uuid;
CREATE UNIQUE INDEX work_items_one_evaluation_per_exercise_idx ON work_items (exercise_id)
  WHERE work_type = 'evaluate_exercise';

CREATE TABLE exercise_evaluation_runs (
  id uuid PRIMARY KEY,
  exercise_id uuid NOT NULL REFERENCES exercise_administrations(id) ON DELETE CASCADE,
  work_id uuid NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  cycle_number integer NOT NULL CHECK (cycle_number >= 1),
  status text NOT NULL CHECK (status IN ('active', 'evaluated', 'error')),
  consecutive_rejections integer NOT NULL DEFAULT 0 CHECK (consecutive_rejections >= 0),
  waited_ms integer NOT NULL DEFAULT 0 CHECK (waited_ms >= 0),
  failure_reason text,
  created_at timestamptz NOT NULL,
  closed_at timestamptz,
  UNIQUE (work_id, cycle_number)
);
CREATE UNIQUE INDEX exercise_evaluation_runs_one_active_idx ON exercise_evaluation_runs (exercise_id)
  WHERE status = 'active';

ALTER TABLE work_items
  ADD CONSTRAINT work_items_cycle_fkey FOREIGN KEY (cycle_id) REFERENCES exercise_evaluation_runs(id) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE exercise_evidences (
  id uuid PRIMARY KEY,
  exercise_id uuid NOT NULL UNIQUE REFERENCES exercise_administrations(id) ON DELETE CASCADE,
  evaluation_run_id uuid NOT NULL REFERENCES exercise_evaluation_runs(id),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  target_id text NOT NULL,
  target_revision integer NOT NULL,
  snapshot_id text,
  outcome text NOT NULL CHECK (outcome IN ('pass', 'partial', 'fail')),
  criteria jsonb NOT NULL,
  detail jsonb NOT NULL,
  perceived_difficulty text CHECK (perceived_difficulty IN ('easy', 'effortful', 'very_hard')),
  answered_at timestamptz NOT NULL,
  reviewer_version text,
  closed_scorer_version text,
  engine_version text NOT NULL,
  policy_version text NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE FUNCTION exercise_evidence_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'exercise evidence is immutable';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER exercise_evidences_immutable
BEFORE UPDATE ON exercise_evidences
FOR EACH ROW EXECUTE FUNCTION exercise_evidence_immutable();

-- Provider attempts now belong either to a model verification or to an evaluation run.
ALTER TABLE provider_attempts
  ALTER COLUMN verification_id DROP NOT NULL,
  DROP CONSTRAINT provider_attempts_work_id_fkey,
  DROP CONSTRAINT provider_attempts_cycle_id_fkey,
  ADD COLUMN evaluation_run_id uuid REFERENCES exercise_evaluation_runs(id) ON DELETE CASCADE,
  ADD CONSTRAINT provider_attempts_one_owner_check CHECK ((verification_id IS NOT NULL) <> (evaluation_run_id IS NOT NULL));
CREATE UNIQUE INDEX provider_attempts_run_number_idx ON provider_attempts (evaluation_run_id, attempt_number)
  WHERE evaluation_run_id IS NOT NULL;

-- Review time is one budget per learner and day; reservations remember the project that made them.
CREATE TABLE learner_review_budgets (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  budget_day date NOT NULL,
  budget_seconds integer NOT NULL CHECK (budget_seconds >= 0),
  reserved_seconds integer NOT NULL DEFAULT 0 CHECK (reserved_seconds >= 0),
  UNIQUE (account_id, budget_day),
  CHECK (reserved_seconds <= budget_seconds)
);

CREATE TABLE review_budget_reservations (
  id uuid PRIMARY KEY,
  budget_id uuid NOT NULL REFERENCES learner_review_budgets(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  command_id uuid NOT NULL,
  seconds integer NOT NULL CHECK (seconds > 0),
  reserved_at timestamptz NOT NULL,
  UNIQUE (account_id, command_id)
);
