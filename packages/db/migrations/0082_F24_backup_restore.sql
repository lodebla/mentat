-- F24: backup and restore that respect the deletions, update with downtime and one version (§16.10, §16.13).

-- The account a deletion entry concerns, as the sha256 (hex) of its random identifier: after the account is gone the register no longer
-- names it, yet a restore of an earlier dump finds the account again by the digest of its id and deletes it once more (F23 review M2).
-- Set on the entries of an account deletion (requested, cancelled, completed); null on the other kinds and on entries written before F24.
ALTER TABLE deletion_events ADD COLUMN account_digest text CHECK (account_digest IS NULL OR account_digest ~ '^[0-9a-f]{64}$');

-- A personal credential (Git token, OAuth link) removed, by whatever path (disconnection, orphan cleanup, account deletion, discarded
-- vault): its random id joins the register, so a restore of an earlier dump does not bring it back (F24 review M3). No secret, no account.
-- The instant is the database clock: the paths that remove credentials are many and carry no instance clock.
ALTER TABLE deletion_events DROP CONSTRAINT deletion_events_object_type_check;
ALTER TABLE deletion_events ADD CONSTRAINT deletion_events_object_type_check
  CHECK (object_type IN ('project', 'session', 'attachment', 'telemetry_request',
    'account_deletion_requested', 'account_deletion_cancelled', 'account_deletion_completed', 'personal_credential'));
CREATE FUNCTION register_personal_credential_removal() RETURNS trigger AS $$
BEGIN
  INSERT INTO deletion_events (object_type, object_id, occurred_at) VALUES ('personal_credential', OLD.id, now())
    ON CONFLICT (object_type, object_id) DO NOTHING;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER secret_credentials_personal_removed
  AFTER DELETE ON secret_credentials
  FOR EACH ROW WHEN (OLD.owner_kind = 'account')
  EXECUTE FUNCTION register_personal_credential_removal();

-- The heartbeat of every running web and worker process: which build version serves this database, and since when it last said so.
-- `mentat update` refuses to migrate while a process of another version beat less than 30 seconds ago; a process stopped gracefully
-- removes its own row. Instants come from the instance clock of the process.
CREATE TABLE runtime_heartbeats (
  process_id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('web', 'worker')),
  version text NOT NULL,
  started_at timestamptz NOT NULL,
  beat_at timestamptz NOT NULL
);
