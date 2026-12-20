-- Bookmarks pin the origin. No copy of an utterance, plan or learner submission belongs in the catalogue.
CREATE TABLE artifact_library (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  source_project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  static_id uuid REFERENCES static_artifacts(id) ON DELETE CASCADE,
  block_id uuid REFERENCES tutor_blocks(id) ON DELETE CASCADE,
  source_target_id text NOT NULL,
  source_revision text NOT NULL,
  source_statement text NOT NULL, source_concept text NOT NULL,
  level smallint NOT NULL CHECK (level BETWEEN 1 AND 3),
  language text NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 140),
  material_type text NOT NULL, summary text NOT NULL,
  content_version integer NOT NULL CHECK (content_version>0),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  saved_at timestamptz NOT NULL,
  CHECK (num_nonnulls(static_id, block_id) = 1),
  UNIQUE (account_id,source_project_id,fingerprint,source_target_id,source_revision,language)
);
CREATE INDEX library_root_static ON artifact_library(static_id) WHERE static_id IS NOT NULL;
CREATE INDEX library_root_block ON artifact_library(block_id) WHERE block_id IS NOT NULL;
CREATE INDEX library_root_project ON artifact_library(source_project_id);
CREATE INDEX library_root_owner ON artifact_library(account_id,saved_at);

CREATE TABLE artifact_library_bindings (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  target_id text NOT NULL,
  target_revision text NOT NULL,
  library_id uuid NOT NULL REFERENCES artifact_library(id) ON DELETE CASCADE,
  linked_at timestamptz NOT NULL,
  PRIMARY KEY (project_id,target_id,target_revision,library_id)
);
CREATE INDEX library_link_origin ON artifact_library_bindings(library_id);

-- A delivered presentation outlives removal from the shelf. Only its attribution and feedback go away.
CREATE TABLE artifact_library_uses (
  entry_id uuid PRIMARY KEY REFERENCES tutor_entries(id) ON DELETE CASCADE,
  library_id uuid NOT NULL REFERENCES artifact_library(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  presented_at timestamptz NOT NULL
);
CREATE INDEX library_uses_by_project ON artifact_library_uses(project_id,library_id);
CREATE INDEX library_uses_by_origin ON artifact_library_uses(library_id);
CREATE TABLE artifact_library_feedback (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  library_id uuid NOT NULL REFERENCES artifact_library(id) ON DELETE CASCADE,
  useful boolean NOT NULL,
  PRIMARY KEY (project_id, library_id)
);
CREATE INDEX library_feedback_origin ON artifact_library_feedback(library_id);

-- Resolve only still-authorized pins. Reads for the Tutor never need the original conversation, artifact source or workspace.
CREATE VIEW available_library_material AS
SELECT l.* FROM artifact_library l
JOIN projects p ON p.id=l.source_project_id AND p.account_id=l.account_id
JOIN project_roadmaps roadmap ON roadmap.project_id=p.id AND roadmap.status='approved'
LEFT JOIN static_artifacts visual ON visual.id=l.static_id
LEFT JOIN tutor_blocks block ON block.id=l.block_id
WHERE (SELECT e.transition FROM object_lifecycle_events e WHERE e.project_id=p.id AND e.object_type='project' AND e.object_id=p.id::text
       ORDER BY e.transition_order DESC LIMIT 1) IS DISTINCT FROM 'archived'
  AND EXISTS (SELECT 1 FROM jsonb_array_elements(roadmap.proposal->'targets') t
               WHERE t->>'id'=l.source_target_id AND t->>'revision'=l.source_revision AND t->>'statement'=l.source_statement
                 AND (t->>'requiredLevel')::int=l.level)
  AND ((visual.id IS NOT NULL AND visual.status='ready' AND visual.retired_at IS NULL AND visual.content_version=l.content_version)
       OR (block.id IS NOT NULL AND l.content_version=1))
  AND NOT EXISTS (SELECT 1 FROM artifact_events f WHERE f.kind IN ('report','browser_failure') AND (f.chart_id=l.static_id OR f.artifact_id=l.block_id))
  AND NOT EXISTS (SELECT 1 FROM static_artifacts a WHERE a.block_id=l.block_id AND (a.status<>'ready' OR a.retired_at IS NOT NULL
      OR EXISTS (SELECT 1 FROM artifact_events f WHERE f.chart_id=a.id AND f.kind IN ('report','browser_failure'))));
