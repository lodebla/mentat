-- A failed explanation can be requested again. No historical reason is submitted retroactively.
CREATE TABLE exercise_contestation_replies (
  id uuid PRIMARY KEY,
  contestation_id uuid NOT NULL REFERENCES evidence_contestations(event_id) ON DELETE CASCADE,
  attempt integer NOT NULL CHECK (attempt > 0),
  status text NOT NULL CHECK (status IN ('pending', 'running', 'held', 'answered', 'failed')),
  message text,
  model_config_id text REFERENCES model_configurations(model_config_id),
  started_at timestamptz,
  call_status text CHECK (call_status IN ('sending', 'received', 'rejected', 'configuration_error', 'failed', 'uncertain')),
  token_usage jsonb,
  cost_usd numeric,
  cost_provenance text,
  UNIQUE (contestation_id, attempt),
  CHECK ((status IN ('held', 'answered')) = (message IS NOT NULL)),
  CHECK (message IS NULL OR (btrim(message) <> '' AND length(message) <= 1200)),
  CHECK ((model_config_id IS NULL) = (started_at IS NULL) AND (started_at IS NULL) = (call_status IS NULL)),
  CHECK (status NOT IN ('running', 'held', 'answered') OR model_config_id IS NOT NULL)
);
CREATE UNIQUE INDEX one_live_contestation_reply ON exercise_contestation_replies(contestation_id) WHERE status <> 'failed';
CREATE INDEX open_contestation_replies ON exercise_contestation_replies(contestation_id) WHERE status IN ('pending', 'running', 'held');
