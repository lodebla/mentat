-- I16: «Dati inviati», revocation and deletion of the telemetry copies (§16.9, §16.10).

-- A telemetry deletion request is recorded in Fondamenta's deletion register, like the erasure of a project, a session or an attachment.
ALTER TABLE deletion_events DROP CONSTRAINT deletion_events_object_type_check;
ALTER TABLE deletion_events ADD CONSTRAINT deletion_events_object_type_check
  CHECK (object_type IN ('project', 'session', 'attachment', 'telemetry_request'));

-- Where a copy was handed (the destination declared when it was taken), so that «Dati inviati» names it and a deletion request reaches the
-- collector that holds it. Rows taken before this migration have none: they read as an unrecorded destination.
-- `withdrawn_at`/`withdrawn_reason`: a copy never sent that will never leave, kept as a marker so that its source is not prepared again:
-- withdrawn by a revocation («mai inviato»), or removed by a deletion request of its learner (no longer listed).
-- `uncertain_at`: a request whose outcome is unknown (timeout, network error) handed the copy over; the collector may hold it, so a refusal
-- answered later never makes it «never handed».
ALTER TABLE content_telemetry_copies
  ADD COLUMN destination text,
  ADD COLUMN withdrawn_at timestamptz,
  ADD COLUMN withdrawn_reason text CHECK (withdrawn_reason IN ('revoked', 'deletion_requested')),
  ADD COLUMN uncertain_at timestamptz,
  ADD CONSTRAINT content_telemetry_copies_withdrawn_check CHECK ((withdrawn_at IS NULL) = (withdrawn_reason IS NULL)),
  ADD CONSTRAINT content_telemetry_copies_withdrawn_no_record_check CHECK (withdrawn_at IS NULL OR record IS NULL);
CREATE INDEX content_telemetry_copies_account_idx ON content_telemetry_copies (account_id, expires_at);

-- The same for the Quality reports, plus the start of the period their facts cover. A report whose request ended with an unknown outcome
-- (or whose run died) is kept without records as a reference (`uncertain_at`), for a deletion request; its facts wait for a new report.
ALTER TABLE quality_reports
  ADD COLUMN destination text,
  ADD COLUMN period_from timestamptz,
  ADD COLUMN uncertain_at timestamptz,
  ADD CONSTRAINT quality_reports_uncertain_check CHECK (uncertain_at IS NULL OR (records IS NULL AND sent_at IS NULL));

-- The accounts whose facts a report counted: the report is of the instance, and a learner sees only that a report left in a period they
-- contributed to (never its content). Kept with the report until its expiry, also after an erasure removes the marks of the facts.
CREATE TABLE quality_report_accounts (
  report_id uuid NOT NULL REFERENCES quality_reports(id) ON DELETE CASCADE,
  account_id uuid NOT NULL,
  PRIMARY KEY (report_id, account_id)
);
CREATE INDEX quality_report_accounts_account_idx ON quality_report_accounts (account_id);
INSERT INTO quality_report_accounts (report_id, account_id)
  SELECT DISTINCT report_id, account_id FROM quality_telemetry_sources WHERE report_id IS NOT NULL;
UPDATE quality_reports r SET period_from = (SELECT min(s.first_seen_at) FROM quality_telemetry_sources s WHERE s.report_id = r.id);

-- A deletion request of telemetry copies: by the learner from «Dati inviati» (`command_id`), by a targeted erasure or by the deletion of the
-- account. It names the Content copies only by their pseudonymous identifiers and keeps the pseudonym of the account (`subject`), so it
-- outlives the account; it never names a Quality report of the instance (an aggregate of at least k learners). `local`: the local copies
-- are removed. `remote`: the request was handed to the collector (2xx, never a confirmation), could not be delivered before the copies it
-- names expired, or was not needed (nothing had left). `attempts`/`next_attempt_at`: the delivery is retried with a growing wait, so that
-- a collector that no longer answers does not hold back the other requests.
CREATE TABLE telemetry_deletion_requests (
  id uuid PRIMARY KEY,
  account_id uuid REFERENCES accounts(id) ON DELETE SET NULL,
  command_id uuid,
  origin text NOT NULL CHECK (origin IN ('learner', 'targeted_erasure', 'account_deletion')),
  requested_at timestamptz NOT NULL,
  subject uuid,
  local text NOT NULL CHECK (local IN ('pending', 'removed')),
  remote text NOT NULL CHECK (remote IN ('pending', 'delivered_unconfirmed', 'undeliverable', 'not_needed')),
  receipt_cursor bigint,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  UNIQUE (account_id, command_id),
  CHECK ((origin = 'learner') = (command_id IS NOT NULL)),
  CHECK (local = 'removed' OR remote = 'pending')
);
CREATE INDEX telemetry_deletion_requests_account_idx ON telemetry_deletion_requests (account_id, requested_at);
CREATE INDEX telemetry_deletion_requests_local_idx ON telemetry_deletion_requests (requested_at) WHERE local = 'pending';
CREATE INDEX telemetry_deletion_requests_remote_idx ON telemetry_deletion_requests (next_attempt_at NULLS FIRST, requested_at)
  WHERE local = 'removed' AND remote = 'pending';

-- The Content copies a request names, with where each was sent and until when it is kept there; `delivered_at` once the collector
-- accepted the request.
CREATE TABLE telemetry_deletion_items (
  request_id uuid NOT NULL REFERENCES telemetry_deletion_requests(id) ON DELETE CASCADE,
  object_id uuid NOT NULL,
  destination text,
  expires_at timestamptz NOT NULL,
  delivered_at timestamptz,
  PRIMARY KEY (request_id, object_id)
);
CREATE INDEX telemetry_deletion_items_object_idx ON telemetry_deletion_items (object_id);

-- The changes of the requests, in order: the cursor of «Dati inviati» and of its event stream.
CREATE TABLE telemetry_deletion_events (
  event_order bigserial PRIMARY KEY,
  request_id uuid NOT NULL REFERENCES telemetry_deletion_requests(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  local text NOT NULL,
  remote text NOT NULL,
  occurred_at timestamptz NOT NULL
);
CREATE INDEX telemetry_deletion_events_account_idx ON telemetry_deletion_events (account_id, event_order);
