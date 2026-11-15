CREATE TABLE learning_concessions (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  fact_type text NOT NULL,
  fact_key text NOT NULL,
  fact jsonb NOT NULL,
  PRIMARY KEY (project_id, fact_type, fact_key)
);
