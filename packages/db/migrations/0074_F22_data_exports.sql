-- F22: the learner's personal export. One row per request of an account; the archive is a file outside the database
-- (MENTAT_EXPORT_DIR), named by the export id only, erased when the link expires.
CREATE TABLE data_exports (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  command_id uuid NOT NULL,
  work_id uuid NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'expired', 'failed')),
  progress_done integer NOT NULL DEFAULT 0 CHECK (progress_done >= 0),
  progress_total integer NOT NULL DEFAULT 0 CHECK (progress_total >= 0),
  -- The account event the receipt hands out as SSE cursor: the stream of this export starts after it.
  cursor_seq bigint NOT NULL,
  requested_at timestamptz NOT NULL,
  started_at timestamptz,
  completed_at timestamptz,
  -- Technical lease of the worker building it (database time): a crashed worker's export is taken again once it lapses, at most three times.
  lease_until timestamptz,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  expires_at timestamptz,
  expired_at timestamptz,
  failed_at timestamptz,
  failure_code text,
  byte_size bigint CHECK (byte_size >= 0),
  -- The completion email: 'none' without SMTP or a verified address, 'pending' until a worker sends it.
  email_status text NOT NULL DEFAULT 'none' CHECK (email_status IN ('none', 'pending', 'sent', 'failed')),
  UNIQUE (account_id, command_id),
  CHECK (status <> 'completed' OR (completed_at IS NOT NULL AND expires_at IS NOT NULL)),
  CHECK (status <> 'expired' OR expired_at IS NOT NULL)
);
-- One export at work per account: the second concurrent request meets this index.
CREATE UNIQUE INDEX data_exports_one_active_idx ON data_exports (account_id) WHERE status IN ('pending', 'running');
CREATE INDEX data_exports_account_idx ON data_exports (account_id, requested_at DESC, id DESC);
CREATE INDEX data_exports_expiry_idx ON data_exports (expires_at) WHERE status = 'completed';
CREATE INDEX data_exports_queue_idx ON data_exports (requested_at) WHERE status IN ('pending', 'running');
CREATE INDEX data_exports_email_idx ON data_exports (completed_at) WHERE email_status = 'pending';

-- The account's event stream (SSE /api/account/data-export/events): progress and completion of its exports, in order.
CREATE TABLE account_events (
  seq bigserial PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  export_id uuid NOT NULL REFERENCES data_exports(id) ON DELETE CASCADE,
  event_type text NOT NULL CHECK (event_type IN ('data_export_progress', 'data_export_completed', 'data_export_failed', 'data_export_expired')),
  data jsonb NOT NULL,
  recorded_at timestamptz NOT NULL
);
CREATE INDEX account_events_account_idx ON account_events (account_id, seq);
CREATE INDEX account_events_export_idx ON account_events (export_id);
