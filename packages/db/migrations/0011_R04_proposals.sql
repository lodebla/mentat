ALTER TABLE project_performance_selections DROP CONSTRAINT project_performance_selections_version_check;
ALTER TABLE project_performance_selections ADD CONSTRAINT project_performance_selections_version_check CHECK (version >= 0);
ALTER TABLE project_performance_selections
  ADD COLUMN proposed jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN diagnostic jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN estimated_starting_point text,
  ADD COLUMN proposal_status text CHECK (proposal_status IN ('pending', 'completed', 'failed'));

CREATE TABLE performance_proposal_runs (
  work_id uuid PRIMARY KEY REFERENCES work_items(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  diagnostic jsonb NOT NULL,
  context jsonb NOT NULL,
  context_version text NOT NULL,
  selection_version integer NOT NULL,
  lease_token uuid,
  consecutive_rejections integer NOT NULL DEFAULT 0 CHECK (consecutive_rejections >= 0),
  waited_ms integer NOT NULL DEFAULT 0 CHECK (waited_ms >= 0),
  model_config_id text REFERENCES model_configurations(model_config_id),
  started_at timestamptz,
  completed_at timestamptz
);
CREATE UNIQUE INDEX performance_proposal_one_active ON performance_proposal_runs (project_id) WHERE completed_at IS NULL;
ALTER TABLE provider_attempts DROP CONSTRAINT provider_attempts_one_owner_check;
ALTER TABLE provider_attempts ADD COLUMN performance_proposal_work_id uuid REFERENCES performance_proposal_runs(work_id) ON DELETE CASCADE;
ALTER TABLE provider_attempts ADD CONSTRAINT provider_attempts_one_owner_check CHECK (num_nonnulls(verification_id, evaluation_run_id, performance_proposal_work_id) = 1);
CREATE UNIQUE INDEX provider_attempts_performance_proposal_number_idx ON provider_attempts (performance_proposal_work_id, attempt_number) WHERE performance_proposal_work_id IS NOT NULL;
