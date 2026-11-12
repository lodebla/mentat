CREATE TABLE model_configurations (
  model_config_id text PRIMARY KEY CHECK (model_config_id ~ '^[a-f0-9]{64}$'),
  role text NOT NULL CHECK (role IN ('tutor', 'reviewer', 'solver', 'exercise_generator', 'roadmap_generator', 'artifact_generator', 'continuity_summary')),
  provider text NOT NULL CHECK (provider IN ('openai', 'openai-compatible', 'anthropic')),
  api text NOT NULL CHECK (api IN ('openai-responses', 'openai-completions', 'anthropic-messages')),
  access_mode text NOT NULL CHECK (access_mode IN ('api_key', 'local')),
  model text NOT NULL,
  endpoint_credential_id uuid,
  api_key_credential_id uuid,
  parameters jsonb NOT NULL,
  prompt_version text NOT NULL,
  pi_ai_version text NOT NULL,
  created_by_account_id uuid REFERENCES accounts(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL,
  CHECK ((access_mode = 'local' AND api_key_credential_id IS NULL) OR (access_mode = 'api_key' AND api_key_credential_id IS NOT NULL))
);

CREATE TABLE model_role_configurations (
  role text PRIMARY KEY CHECK (role IN ('tutor', 'reviewer', 'solver', 'exercise_generator', 'roadmap_generator', 'artifact_generator', 'continuity_summary')),
  model_config_id text NOT NULL REFERENCES model_configurations(model_config_id),
  verification_status text NOT NULL CHECK (verification_status IN ('experimental', 'verified', 'limited', 'unsuitable')),
  verification_outcome jsonb,
  updated_at timestamptz NOT NULL
);

CREATE TABLE model_verifications (
  id uuid PRIMARY KEY,
  work_id uuid NOT NULL UNIQUE,
  cycle_id uuid NOT NULL UNIQUE,
  requested_by_account_id uuid REFERENCES accounts(id) ON DELETE SET NULL,
  role text NOT NULL CHECK (role IN ('tutor', 'reviewer', 'solver', 'exercise_generator', 'roadmap_generator', 'artifact_generator', 'continuity_summary')),
  model_config_id text NOT NULL REFERENCES model_configurations(model_config_id),
  status text NOT NULL CHECK (status IN ('queued', 'running', 'passed', 'unsuitable', 'failed', 'rejected', 'configuration_error', 'uncertain', 'quota_exhausted')),
  approved_at timestamptz NOT NULL,
  accepted_at timestamptz NOT NULL,
  queued_at timestamptz,
  available_at timestamptz NOT NULL,
  started_at timestamptz,
  completed_at timestamptz,
  consecutive_rejections integer NOT NULL DEFAULT 0 CHECK (consecutive_rejections >= 0),
  waited_ms integer NOT NULL DEFAULT 0 CHECK (waited_ms >= 0),
  outcome jsonb,
  updated_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX model_verifications_one_active_role_idx ON model_verifications (role)
  WHERE status IN ('queued', 'running');

CREATE INDEX model_verifications_queue_idx ON model_verifications (available_at) WHERE status = 'queued' AND queued_at IS NULL;
CREATE INDEX model_verifications_requester_idx ON model_verifications (requested_by_account_id, accepted_at DESC);

CREATE TABLE provider_attempts (
  id uuid PRIMARY KEY,
  verification_id uuid NOT NULL REFERENCES model_verifications(id) ON DELETE CASCADE,
  work_id uuid NOT NULL REFERENCES model_verifications(work_id) ON DELETE CASCADE,
  cycle_id uuid NOT NULL REFERENCES model_verifications(cycle_id) ON DELETE CASCADE,
  model_config_id text NOT NULL REFERENCES model_configurations(model_config_id),
  role text NOT NULL CHECK (role IN ('tutor', 'reviewer', 'solver', 'exercise_generator', 'roadmap_generator', 'artifact_generator', 'continuity_summary')),
  attempt_number integer NOT NULL CHECK (attempt_number >= 1),
  status text NOT NULL CHECK (status IN ('sending', 'rejected', 'configuration_error', 'failed', 'uncertain', 'received')),
  attempt_class text CHECK (attempt_class IN ('rejected', 'configuration_error', 'failed', 'uncertain', 'received')),
  cause text CHECK (cause IN ('provider_fault', 'invalid_output', 'stopped')),
  validation text CHECK (validation IN ('pending', 'accepted', 'refused')),
  unavailability text CHECK (unavailability IN ('provider_busy', 'quota_exhausted', 'reconnect_required', 'misconfigured')),
  started_at timestamptz NOT NULL,
  completed_at timestamptz,
  duration_ms integer CHECK (duration_ms >= 0),
  first_token_ms integer CHECK (first_token_ms >= 0),
  provider_status integer,
  retry_after_ms integer CHECK (retry_after_ms >= 0),
  request_capabilities jsonb CHECK (
    request_capabilities IS NULL OR (
      jsonb_typeof(request_capabilities) = 'object' AND
      jsonb_typeof(request_capabilities->'strictTools') = 'boolean' AND
      jsonb_typeof(request_capabilities->'parallelToolCallsDisabled') = 'boolean'
    )
  ),
  error_message text,
  raw_output jsonb,
  token_usage jsonb,
  cost_usd numeric CHECK (cost_usd >= 0),
  cost_provenance text CHECK (cost_provenance IN ('provider_reported', 'catalog_estimate', 'subscription_equivalent', 'not_executed', 'unavailable', 'unknown')),
  UNIQUE (verification_id, attempt_number)
);

CREATE INDEX provider_attempts_verification_idx ON provider_attempts (verification_id, attempt_number);
