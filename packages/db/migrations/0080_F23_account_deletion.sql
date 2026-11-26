-- F23: deletion of an account with an immediate block (§16.10).

-- The pending request of an account: by the learner (password and confirmation) or, self-hosted, by the administrator. While it exists the
-- account is blocked (`accounts.deactivated_at` is set, and restored from `previous_deactivated_at` by a cancellation); at `delete_after`
-- the worker removes the account with everything it reaches. Only the requester (`requested_by`) may cancel. The row goes with the
-- account, so nothing outlives the completion except the random `id` in the deletion register.
CREATE TABLE account_deletion_requests (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
  command_id uuid NOT NULL,
  requested_by text NOT NULL CHECK (requested_by IN ('learner', 'administrator')),
  requested_at timestamptz NOT NULL,
  delete_after timestamptz NOT NULL,
  immediate boolean NOT NULL,
  previous_deactivated_at timestamptz,
  -- Completions failed in a row and the earliest next one: a request that always fails waits longer and longer, never holding the others.
  failures integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  -- sha256 of the one-time cancellation code of the learner's own request (128 random bits, shown once in the receipt); null for the
  -- administrator's request and for «Cancella subito», which have no code. The code itself is never stored.
  cancel_code_hash text,
  CHECK (delete_after >= requested_at)
);
CREATE INDEX account_deletion_requests_due_idx ON account_deletion_requests (delete_after);

-- The minimal deletion register: request, cancellation and completion of an account deletion, named by the random id of the request.
ALTER TABLE deletion_events DROP CONSTRAINT deletion_events_object_type_check;
ALTER TABLE deletion_events ADD CONSTRAINT deletion_events_object_type_check
  CHECK (object_type IN ('project', 'session', 'attachment', 'telemetry_request',
    'account_deletion_requested', 'account_deletion_cancelled', 'account_deletion_completed'));

-- Append-only: no entry changes, and one leaves only through the register's own expiry (90 days of backups plus the seven days of the
-- grace period), which sets `mentat.deletion_log_expiry` in its transaction.
CREATE FUNCTION protect_deletion_events() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('mentat.deletion_log_expiry', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'The deletion register is append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER deletion_events_append_only
  BEFORE UPDATE OR DELETE ON deletion_events
  FOR EACH ROW
  EXECUTE FUNCTION protect_deletion_events();
CREATE INDEX deletion_events_occurred_idx ON deletion_events (occurred_at);

-- A decision taken by an account that is later deleted stays a decision of the instance (or of the learner it concerns) without its author:
-- deleting the last administrator must keep the instance's telemetry levels, and a learner's history keeps the administrator's choices.
ALTER TABLE telemetry_decisions ALTER COLUMN author_account_id DROP NOT NULL;
ALTER TABLE telemetry_decisions DROP CONSTRAINT telemetry_decisions_author_account_id_fkey;
ALTER TABLE telemetry_decisions ADD CONSTRAINT telemetry_decisions_author_account_id_fkey
  FOREIGN KEY (author_account_id) REFERENCES accounts(id) ON DELETE SET NULL;
CREATE OR REPLACE FUNCTION reject_telemetry_decision_update() RETURNS trigger AS $$
BEGIN
  -- The only change allowed: the author's link removed by the deletion of that account.
  IF NEW.author_account_id IS NULL AND OLD.author_account_id IS NOT NULL
     AND (to_jsonb(NEW) - 'author_account_id') = (to_jsonb(OLD) - 'author_account_id') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Telemetry decisions are append-only';
END;
$$ LANGUAGE plpgsql;
