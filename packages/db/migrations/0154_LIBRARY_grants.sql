-- Recreating a binding is a new permission, even at the same clock tick.
ALTER TABLE artifact_library_bindings ADD COLUMN grant_id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE;

ALTER TABLE tutor_turns DROP CONSTRAINT tutor_turns_failure_unavailability_check,
  ADD CONSTRAINT tutor_turns_failure_unavailability_check CHECK (failure_unavailability IN (
    'reconnect_required', 'misconfigured', 'key_missing', 'key_unreadable', 'key_wrong', 'key_check_missing', 'secret_corrupt', 'library_changed'
  ));
