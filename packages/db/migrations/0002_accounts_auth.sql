ALTER TABLE accounts
  ADD COLUMN username text,
  ADD COLUMN email_verified_at timestamptz;

CREATE UNIQUE INDEX accounts_username_unique ON accounts (lower(username)) WHERE username IS NOT NULL;

CREATE TABLE account_email_tokens (
  token_hash text PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('verify_email', 'reset_password')),
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE INDEX account_email_tokens_account_purpose_idx ON account_email_tokens (account_id, purpose);
CREATE INDEX account_email_tokens_expires_at_idx ON account_email_tokens (expires_at);

CREATE TABLE auth_rate_limits (
  key_hash text PRIMARY KEY,
  window_started_at timestamptz NOT NULL,
  attempts integer NOT NULL CHECK (attempts > 0)
);

CREATE INDEX auth_rate_limits_window_started_at_idx ON auth_rate_limits (window_started_at);

