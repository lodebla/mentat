ALTER TABLE accounts
  ADD COLUMN birth_year integer,
  ADD COLUMN is_test boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT accounts_birth_year_check CHECK (birth_year IS NULL OR birth_year BETWEEN 1900 AND 2200);

CREATE FUNCTION protect_account_classification() RETURNS trigger AS $$
BEGIN
  IF OLD.is_test IS DISTINCT FROM NEW.is_test THEN
    RAISE EXCEPTION 'Account test classification is immutable';
  END IF;
  IF OLD.birth_year IS NOT NULL AND OLD.birth_year IS DISTINCT FROM NEW.birth_year THEN
    RAISE EXCEPTION 'Account birth year is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER accounts_classification_immutable
  BEFORE UPDATE ON accounts
  FOR EACH ROW
  EXECUTE FUNCTION protect_account_classification();

CREATE TABLE telemetry_decisions (
  id uuid PRIMARY KEY,
  decision_order bigserial NOT NULL UNIQUE,
  scope text NOT NULL CHECK (scope IN ('instance', 'account')),
  account_id uuid REFERENCES accounts(id) ON DELETE CASCADE,
  author_account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  level text NOT NULL CHECK (level IN ('diagnostics', 'quality', 'content')),
  enabled boolean NOT NULL,
  destination text,
  information_version text NOT NULL,
  decided_at timestamptz NOT NULL,
  CHECK ((scope = 'instance' AND account_id IS NULL) OR (scope = 'account' AND account_id IS NOT NULL))
);

CREATE INDEX telemetry_decisions_latest_idx
  ON telemetry_decisions (scope, account_id, level, decided_at, decision_order);

CREATE FUNCTION reject_telemetry_decision_update() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Telemetry decisions are append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER telemetry_decisions_immutable
  BEFORE UPDATE ON telemetry_decisions
  FOR EACH ROW
  EXECUTE FUNCTION reject_telemetry_decision_update();
