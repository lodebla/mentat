-- Explicit removal of a source or annotation records only its random UUID. No content or account in the log.
ALTER TABLE deletion_events DROP CONSTRAINT deletion_events_object_type_check;
ALTER TABLE deletion_events ADD CONSTRAINT deletion_events_object_type_check
  CHECK (object_type IN ('project', 'session', 'attachment', 'telemetry_request',
    'account_deletion_requested', 'account_deletion_cancelled', 'account_deletion_completed', 'personal_credential', 'notebook_item'));
