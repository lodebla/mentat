-- V06: the last effective study activity is read from the project logs; the review reminder is an explicit, optional preference.
CREATE INDEX project_events_study_activity_idx
  ON project_events (project_id, occurred_at DESC, seq DESC)
  WHERE event_type = 'study_activity_recorded';

CREATE TABLE learner_reminder_preferences (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  enabled boolean NOT NULL,
  channel text CHECK (channel IN ('email', 'push')),
  local_time text CHECK (local_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  time_zone text NOT NULL DEFAULT 'UTC',
  updated_at timestamptz NOT NULL,
  -- The last time a reminder job evaluated this learner, whether or not it sent anything.
  last_checked_at timestamptz,
  CHECK (NOT enabled OR (channel IS NOT NULL AND local_time IS NOT NULL))
);

-- One row per reminder handed to a channel; the ordinal of the learner's local day keeps concurrent jobs within the daily limit.
CREATE TABLE reminder_deliveries (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('email', 'push')),
  local_date date NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal >= 1),
  status text NOT NULL CHECK (status IN ('sending', 'sent', 'failed')),
  scheduled_at timestamptz NOT NULL,
  sent_at timestamptz,
  UNIQUE (account_id, local_date, ordinal)
);
CREATE INDEX reminder_deliveries_account_idx ON reminder_deliveries (account_id, scheduled_at);
