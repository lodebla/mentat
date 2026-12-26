CREATE TABLE learning_paths (
  id uuid PRIMARY KEY,
  creator_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- Do not reuse the number of an erased edition: a learner may still own its copy.
  last_edition integer NOT NULL DEFAULT 0,
  source_project_id uuid NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE
);
CREATE TABLE path_releases (
  id uuid PRIMARY KEY,
  path_id uuid NOT NULL REFERENCES learning_paths(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  rights_version integer NOT NULL CHECK (rights_version = 1),
  edition integer NOT NULL CHECK (edition >= 1),
  status text NOT NULL CHECK (status IN ('pending','published','rejected','withdrawn','superseded')),
  submission_digest text NOT NULL CHECK (submission_digest ~ '^[0-9a-f]{64}$'),
  selection jsonb NOT NULL,
  template jsonb NOT NULL,
  -- Private lineage survives removal of the pin from the library.
  source_sessions uuid[] NOT NULL,
  created_at timestamptz NOT NULL,
  decided_by uuid REFERENCES accounts(id) ON DELETE SET NULL,
  decided_at timestamptz,
  published_at timestamptz,
  reason text,
  UNIQUE (path_id, request_id),
  UNIQUE (path_id, edition)
);
CREATE INDEX path_release_command ON path_releases(request_id);
CREATE UNIQUE INDEX one_live_edition ON path_releases(path_id) WHERE status = 'published';
CREATE UNIQUE INDEX one_submission ON path_releases(path_id) WHERE status = 'pending';
CREATE TABLE path_copies (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  path_id uuid REFERENCES learning_paths(id) ON DELETE SET NULL,
  edition integer NOT NULL CHECK (edition >= 1),
  following boolean NOT NULL,
  materials jsonb NOT NULL
);
CREATE INDEX copies_by_path ON path_copies(path_id) WHERE following;

-- A release is a reviewed snapshot, never a link into a creator's notes. Hiding the
-- creator or the project removes the offer; already delivered copies are independent.
CREATE VIEW live_path_releases AS
SELECT r.id, r.path_id, r.edition
FROM path_releases r
JOIN learning_paths l ON l.id = r.path_id
JOIN accounts a ON a.id = l.creator_id
JOIN projects p ON p.id = l.source_project_id AND p.account_id = a.id
WHERE r.status = 'published' AND a.deactivated_at IS NULL AND p.status = 'ready'
  AND NOT COALESCE((SELECT transition = 'archived' FROM object_lifecycle_events e
    WHERE e.project_id = p.id AND e.object_id = p.id::text AND e.object_type = 'project'
    ORDER BY transition_order DESC LIMIT 1), false);
