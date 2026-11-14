ALTER TABLE secret_credentials ADD COLUMN active boolean NOT NULL DEFAULT true;
DROP INDEX secret_credentials_instance_provider_unique;
CREATE UNIQUE INDEX secret_credentials_instance_provider_unique
  ON secret_credentials (kind, provider) WHERE owner_kind = 'instance' AND active;
