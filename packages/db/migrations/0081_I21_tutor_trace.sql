-- I21: the Tutor's turn trace and the QA simulations of provider outcomes (§4.10, §16.11).

-- A simulation armed by the owner of a test account, tester view enabled and on, for one project and one role. It replaces the
-- provider call of the next `invocations` invocations of that role in that project (none of another project or account) with the
-- outcome; `remaining` counts down as invocations take it, a new simulation for the same project and role cancels the armed one, one no
-- invocation took by `expires_at` is disarmed, and so is any while the account's tester view is off or no longer enabled.
CREATE TABLE provider_simulations (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  command_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('tutor', 'reviewer')),
  outcome text NOT NULL CHECK (outcome IN ('provider_failure', 'timeout', 'quota_exhausted')),
  invocations integer NOT NULL CHECK (invocations >= 1),
  remaining integer NOT NULL CHECK (remaining >= 0 AND remaining <= invocations),
  armed_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  first_used_at timestamptz,
  cancelled_at timestamptz,
  UNIQUE (account_id, command_id)
);
CREATE INDEX provider_simulations_armed_idx ON provider_simulations (project_id, role, armed_at) WHERE remaining > 0 AND cancelled_at IS NULL;

-- The invocation a simulation replaced: recognizable in the operations view and in the instance diagnostics.
ALTER TABLE provider_attempts ADD COLUMN simulation_id uuid REFERENCES provider_simulations(id) ON DELETE SET NULL;
CREATE INDEX provider_attempts_simulation_idx ON provider_attempts (simulation_id) WHERE simulation_id IS NOT NULL;

-- The trace of a Tutor invocation (prompt outline, tool calls, refusals, blocks, corrections, raw output), redacted before it is saved.
-- A technical log: the technical retention clears it with the raw output, 90 days after the turn ended.
ALTER TABLE provider_attempts ADD COLUMN trace jsonb CHECK (trace IS NULL OR jsonb_typeof(trace) = 'array');
