-- L3POOL: besides the silence ceiling and a cancellation, Mentat stops an invocation that sends no content within the first-content
-- limit (`no_content`) or lasts beyond the total duration limit (`total_duration`). No existing row changes: before this migration no
-- invocation was stopped that way (the long calls of production ended as interrupted streams, cause `provider_fault`).
ALTER TABLE provider_attempts DROP CONSTRAINT provider_attempts_stop_reason_check,
  ADD CONSTRAINT provider_attempts_stop_reason_check CHECK (stop_reason IN ('silence', 'no_content', 'total_duration', 'cancelled'));
