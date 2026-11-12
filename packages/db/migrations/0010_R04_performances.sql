CREATE TABLE project_performance_selections (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  confirmed jsonb NOT NULL CHECK (jsonb_typeof(confirmed) = 'array')
);
