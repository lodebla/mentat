-- T23: the Tutor, Reviewer and solver are verified by scenario suites. Each run of a scenario is recorded with its outcome; its
-- provider attempts stay owned by the verification (one numbering per verification) and point at the run they belong to.
-- Verifications stored before T23 have no runs: their classification is read from their status.
CREATE TABLE model_verification_runs (
  id uuid PRIMARY KEY,
  verification_id uuid NOT NULL REFERENCES model_verifications(id) ON DELETE CASCADE,
  scenario_id text NOT NULL CHECK (length(scenario_id) BETWEEN 1 AND 64),
  run_number integer NOT NULL CHECK (run_number >= 1),
  status text NOT NULL CHECK (status IN ('running', 'passed', 'failed', 'unevaluable')),
  eliminatory_failure text,
  failure text,
  started_at timestamptz NOT NULL,
  completed_at timestamptz,
  UNIQUE (verification_id, run_number),
  CHECK (eliminatory_failure IS NULL OR status = 'failed'),
  CHECK ((status = 'running') = (completed_at IS NULL))
);
CREATE UNIQUE INDEX model_verification_runs_one_running ON model_verification_runs(verification_id) WHERE status = 'running';

ALTER TABLE provider_attempts ADD COLUMN verification_run_id uuid REFERENCES model_verification_runs(id) ON DELETE CASCADE;
CREATE INDEX provider_attempts_verification_run_idx ON provider_attempts(verification_run_id) WHERE verification_run_id IS NOT NULL;

-- «limitato»: a scenario that is not eliminatory failed; the role stays usable.
ALTER TABLE model_verifications DROP CONSTRAINT model_verifications_status_check;
ALTER TABLE model_verifications ADD CONSTRAINT model_verifications_status_check
  CHECK (status IN ('queued', 'running', 'passed', 'limited', 'unsuitable', 'failed', 'rejected', 'configuration_error', 'uncertain', 'quota_exhausted'));
