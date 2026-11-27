-- F25: the operational status reads, for each role, the last completed invocation of its active configuration.
CREATE INDEX provider_attempts_config_completed_idx ON provider_attempts (model_config_id, role, completed_at DESC) WHERE completed_at IS NOT NULL;
