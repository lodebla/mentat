CREATE TABLE project_web_search (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  provider text,
  version integer NOT NULL CHECK (version > 0)
);
CREATE INDEX web_search_private_project ON project_events(project_id) WHERE event_type = 'web_search_changed';

ALTER TABLE tutor_entries
  ADD COLUMN web_resources jsonb CHECK (jsonb_array_length(web_resources) BETWEEN 1 AND 2),
  ADD COLUMN web_search_issue text CHECK (web_search_issue IN ('empty','unavailable','refused')),
  ADD CHECK (num_nonnulls(web_resources, web_search_issue) <= 1);
