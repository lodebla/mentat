-- F24: backup and restore that respect the deletions, update with downtime and one version (§16.10, §16.13).

-- The account a deletion entry concerns, as the sha256 (hex) of its random identifier: after the account is gone the register no longer
-- names it, yet a restore of an earlier dump finds the account again by the digest of its id and deletes it once more (F23 review M2).
-- Set on the entries of an account deletion (requested, cancelled, completed); null on the other kinds and on entries written before F24.
ALTER TABLE deletion_events ADD COLUMN account_digest text CHECK (account_digest IS NULL OR account_digest ~ '^[0-9a-f]{64}$');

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
