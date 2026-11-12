ALTER TABLE secret_credentials
  ADD COLUMN conditions_summary text,
  ADD CONSTRAINT secret_credentials_conditions_summary_check
    CHECK (conditions_summary IS NULL OR kind = 'provider_endpoint');

CREATE TABLE provider_disclosure_acknowledgements (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('tutor', 'reviewer', 'solver', 'exercise_generator', 'roadmap_generator', 'artifact_generator', 'continuity_summary')),
  disclosure_id text NOT NULL CHECK (disclosure_id ~ '^[a-f0-9]{64}$'),
  acknowledged_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, role, disclosure_id)
);
