CREATE TABLE roadmap_patch_proposals (
  work_id uuid PRIMARY KEY REFERENCES roadmap_generation_runs(work_id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  base_version integer NOT NULL CHECK (base_version > 0),
  previous_work_id uuid REFERENCES roadmap_patch_proposals(work_id) ON DELETE SET NULL,
  request text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'proposed', 'failed')),
  operations jsonb NOT NULL DEFAULT '[]'::jsonb,
  effects jsonb NOT NULL DEFAULT '[]'::jsonb,
  preview jsonb,
  issues jsonb NOT NULL DEFAULT '[]'::jsonb,
  failure text,
  created_at timestamptz NOT NULL,
  completed_at timestamptz,
  UNIQUE (project_id, version)
);
