CREATE TABLE secret_credentials (
  id uuid PRIMARY KEY,
  owner_kind text NOT NULL,
  account_id uuid REFERENCES accounts(id) ON DELETE CASCADE,
  kind text NOT NULL,
  provider text NOT NULL,
  source_id uuid,
  source_origin text,
  last_four text,
  linked_at timestamptz NOT NULL,
  key_id text NOT NULL,
  ciphertext text NOT NULL,
  CONSTRAINT secret_credentials_owner_kind_check CHECK (
    (owner_kind = 'instance' AND account_id IS NULL AND kind IN ('provider_api_key', 'provider_endpoint')) OR
    (owner_kind = 'account' AND account_id IS NOT NULL AND kind IN ('provider_oauth', 'git_token'))
  ),
  CONSTRAINT secret_credentials_source_scope_check CHECK (
    (kind = 'git_token' AND source_id IS NOT NULL AND source_origin ~ '^https://[^/@?#]+$') OR
    (kind <> 'git_token' AND source_id IS NULL AND source_origin IS NULL)
  ),
  CONSTRAINT secret_credentials_last_four_check CHECK (last_four IS NULL OR length(last_four) <= 4)
);

CREATE INDEX secret_credentials_owner_idx ON secret_credentials (owner_kind, account_id, kind, provider);
CREATE INDEX secret_credentials_key_idx ON secret_credentials (key_id);
CREATE UNIQUE INDEX secret_credentials_instance_provider_unique
  ON secret_credentials (kind, provider) WHERE owner_kind = 'instance';
CREATE UNIQUE INDEX secret_credentials_account_oauth_unique
  ON secret_credentials (account_id, provider) WHERE kind = 'provider_oauth';
CREATE UNIQUE INDEX secret_credentials_account_git_unique
  ON secret_credentials (account_id, source_id) WHERE kind = 'git_token';

CREATE TABLE secret_key_checks (
  key_id text PRIMARY KEY,
  value text NOT NULL,
  created_at timestamptz NOT NULL
);
