ALTER TABLE tutor_turns ADD COLUMN provider_wait_ms integer CHECK (provider_wait_ms >= 0 AND provider_wait_ms <= 60000);
