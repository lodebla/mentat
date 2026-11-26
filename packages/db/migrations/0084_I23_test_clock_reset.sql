-- I23: the test clock of a test account and the reset of a test project (§16.11).

-- Whole days the account's learning time runs ahead of the instance clock. Only a test account can have one: the instance clock, and
-- every other account's, never move.
ALTER TABLE accounts ADD COLUMN test_clock_offset_days integer NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD CONSTRAINT accounts_test_clock_offset_check CHECK (test_clock_offset_days >= 0 AND (is_test OR test_clock_offset_days = 0));

-- The receipts of the QA commands of a test account (clock advances and project resets): the same commandId returns the same receipt and
-- has no new effect.
CREATE TABLE test_qa_commands (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  command_id uuid NOT NULL,
  command_type text NOT NULL CHECK (command_type IN ('advance_test_clock', 'reset_test_project')),
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  payload jsonb NOT NULL,
  receipt jsonb NOT NULL,
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, command_id)
);
