ALTER TABLE model_configurations DROP CONSTRAINT IF EXISTS model_configurations_access_mode_check;
ALTER TABLE model_configurations DROP CONSTRAINT IF EXISTS model_configurations_access_credentials_check;
ALTER TABLE model_configurations DROP CONSTRAINT IF EXISTS model_configurations_check;
ALTER TABLE model_configurations
  ADD CONSTRAINT model_configurations_access_mode_check
    CHECK (access_mode IN ('api_key', 'local', 'subscription')),
  ADD CONSTRAINT model_configurations_access_credentials_check
    CHECK (
      (access_mode = 'local' AND api_key_credential_id IS NULL) OR
      (access_mode = 'api_key' AND api_key_credential_id IS NOT NULL) OR
      (access_mode = 'subscription' AND provider = 'openai' AND api = 'openai-responses'
        AND endpoint_credential_id IS NULL AND api_key_credential_id IS NULL)
    );

CREATE TABLE instance_identity (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  chatgpt_agent_host_id uuid NOT NULL UNIQUE
);
