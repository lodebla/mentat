ALTER TABLE provider_attempts DROP CONSTRAINT provider_attempts_unavailability_check;
ALTER TABLE provider_attempts ADD CONSTRAINT provider_attempts_unavailability_check
  CHECK (unavailability IN ('provider_busy', 'quota_exhausted', 'reconnect_required', 'misconfigured',
    'key_missing', 'key_unreadable', 'key_wrong', 'key_check_missing', 'secret_corrupt'));
