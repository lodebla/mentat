-- T22: charts with data downloaded from `dataSource`, immutable content versions and «Aggiorna dati».
-- Rows written before this migration keep version 1 and no data source.
ALTER TABLE static_artifacts
  ADD COLUMN content_version integer NOT NULL DEFAULT 1 CHECK (content_version >= 1),
  ADD COLUMN data_source jsonb,
  ADD COLUMN data_retrieved_at timestamptz,
  ADD COLUMN data_sha256 text,
  ADD CONSTRAINT static_artifacts_data_copy_check CHECK (data_source IS NULL OR (data_retrieved_at IS NOT NULL AND data_sha256 IS NOT NULL));

-- Earlier versions of an artifact, kept as product data for replay; the current one stays in static_artifacts.
CREATE TABLE static_artifact_versions (
  artifact_id uuid NOT NULL REFERENCES static_artifacts(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version >= 1),
  source text NOT NULL,
  svg text NOT NULL,
  semantic_summary text NOT NULL,
  controls jsonb,
  sampled_states integer,
  data_source jsonb,
  data_retrieved_at timestamptz,
  data_sha256 text,
  replaced_at timestamptz NOT NULL,
  PRIMARY KEY (artifact_id, version)
);

CREATE TABLE artifact_data_refreshes (
  work_id uuid PRIMARY KEY REFERENCES work_items(id) ON DELETE CASCADE,
  artifact_id uuid NOT NULL REFERENCES static_artifacts(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('accepted', 'running', 'updated', 'up_to_date', 'failed')),
  message text,
  from_version integer NOT NULL CHECK (from_version >= 1),
  to_version integer CHECK (to_version > from_version),
  accepted_at timestamptz NOT NULL,
  -- The description the generator wrote for exactly these downloaded bytes: a restart before publishing reuses it without a new request.
  described_sha256 text,
  described_summary text,
  completed_at timestamptz
);
-- One refresh at a time per artifact.
CREATE UNIQUE INDEX artifact_data_refreshes_one_active ON artifact_data_refreshes(artifact_id) WHERE status IN ('accepted', 'running');
CREATE INDEX artifact_data_refreshes_latest ON artifact_data_refreshes(artifact_id, accepted_at DESC);
