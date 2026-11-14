CREATE TABLE project_roadmaps (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  status text NOT NULL CHECK (status IN ('pending', 'proposed', 'failed', 'approved')),
  proposal jsonb,
  issues jsonb NOT NULL DEFAULT '[]'::jsonb,
  performance_version integer NOT NULL,
  current_work_id uuid REFERENCES work_items(id) ON DELETE SET NULL,
  failure text,
  approved_at timestamptz,
  approved_performances jsonb,
  approved_issues jsonb
);

CREATE TABLE roadmap_generation_runs (
  work_id uuid PRIMARY KEY REFERENCES work_items(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  context jsonb NOT NULL,
  performance_version integer NOT NULL,
  roadmap_version integer NOT NULL,
  policy_version text NOT NULL DEFAULT 'roadmap-generation-v1',
  max_restarts integer NOT NULL CHECK (max_restarts BETWEEN 0 AND 1),
  cycle integer NOT NULL DEFAULT 0 CHECK (cycle BETWEEN 0 AND 1),
  cycle_id uuid NOT NULL,
  model_config_id text REFERENCES model_configurations(model_config_id),
  consecutive_rejections integer NOT NULL DEFAULT 0,
  waited_ms integer NOT NULL DEFAULT 0,
  started_at timestamptz,
  completed_at timestamptz
);

ALTER TABLE provider_attempts DROP CONSTRAINT provider_attempts_one_owner_check;
ALTER TABLE provider_attempts ADD COLUMN roadmap_generation_work_id uuid REFERENCES roadmap_generation_runs(work_id) ON DELETE CASCADE;
ALTER TABLE provider_attempts ADD CONSTRAINT provider_attempts_one_owner_check CHECK (num_nonnulls(verification_id, evaluation_run_id, performance_proposal_work_id, roadmap_generation_work_id) = 1);
CREATE UNIQUE INDEX provider_attempts_roadmap_number_idx ON provider_attempts (roadmap_generation_work_id, attempt_number) WHERE roadmap_generation_work_id IS NOT NULL;

ALTER TABLE provider_attempts ADD COLUMN roadmap_validation_issues jsonb;