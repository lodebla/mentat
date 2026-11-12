ALTER TABLE accounts
  ADD COLUMN password_change_required boolean NOT NULL DEFAULT false,
  ADD COLUMN deactivated_at timestamptz;

ALTER TABLE sessions
  ADD COLUMN id uuid,
  ADD COLUMN user_agent text,
  ADD COLUMN last_used_at timestamptz;

UPDATE sessions SET id = gen_random_uuid(), last_used_at = issued_at;

ALTER TABLE sessions
  ALTER COLUMN id SET DEFAULT gen_random_uuid(),
  ALTER COLUMN id SET NOT NULL,
  ALTER COLUMN last_used_at SET NOT NULL,
  DROP CONSTRAINT sessions_pkey,
  ADD CONSTRAINT sessions_pkey PRIMARY KEY (id),
  ADD CONSTRAINT sessions_token_hash_unique UNIQUE (token_hash);


CREATE TABLE account_security_events (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  event_type text NOT NULL CHECK (event_type IN (
    'operator_password_reset',
    'temporary_password_login',
    'password_reset_by_email',
    'password_changed',
    'sessions_revoked',
    'account_deactivated',
    'account_reactivated'
  )),
  occurred_at timestamptz NOT NULL
);
CREATE INDEX account_security_events_account_occurred_idx
  ON account_security_events (account_id, occurred_at);
