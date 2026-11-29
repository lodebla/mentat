CREATE TABLE local_repository_listings (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  repositories jsonb CHECK (repositories IS NULL OR jsonb_typeof(repositories) = 'array')
);

ALTER TABLE repository_sources
  ADD COLUMN is_private boolean NOT NULL DEFAULT false;
