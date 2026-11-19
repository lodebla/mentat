-- Interactive charts are generated like static artifacts: same work item, checks and attempts,
-- with their own phase for the fixed-chart fallback (three attempts as interactive, three as fixed).
ALTER TABLE static_artifacts DROP CONSTRAINT static_artifacts_type_check;
ALTER TABLE static_artifacts ADD CONSTRAINT static_artifacts_type_check CHECK (type IN ('diagram','chart','interactive_chart'));
ALTER TABLE static_artifacts DROP CONSTRAINT static_artifacts_attempts_check;
ALTER TABLE static_artifacts ADD CONSTRAINT static_artifacts_attempts_check CHECK (attempts BETWEEN 0 AND 6);
-- An interactive request whose published artifact is the fixed chart of the same goal.
ALTER TABLE static_artifacts ADD COLUMN fixed_fallback boolean NOT NULL DEFAULT false;
-- Controls found by the checks and number of states the deterministic sample ran.
ALTER TABLE static_artifacts ADD COLUMN controls jsonb;
ALTER TABLE static_artifacts ADD COLUMN sampled_states integer CHECK (sampled_states >= 1);
-- Control values of the learner are ArtifactEvents of the chart; the state is the latest event.
ALTER TABLE artifact_events ALTER COLUMN artifact_id DROP NOT NULL;
ALTER TABLE artifact_events ADD COLUMN chart_id uuid REFERENCES static_artifacts(id) ON DELETE CASCADE;
ALTER TABLE artifact_events ADD CONSTRAINT artifact_events_one_owner CHECK (num_nonnulls(artifact_id, chart_id) = 1);
ALTER TABLE artifact_events ADD CONSTRAINT artifact_events_chart_version UNIQUE (chart_id, version);
ALTER TABLE artifact_events DROP CONSTRAINT artifact_events_kind_check;
ALTER TABLE artifact_events ADD CONSTRAINT artifact_events_kind_check CHECK (kind IN ('step_reached','controls_set'));
