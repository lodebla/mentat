-- I11: the personal dashboard reads the owner's projects one by one, starting from the project on every table it touches.
-- Evaluation cycles of an administration (latencies, Reviewer errors and technical failures, the calls of an evaluation).
CREATE INDEX exercise_evaluation_runs_exercise_idx ON exercise_evaluation_runs (exercise_id, cycle_number);
-- Generated visual artifacts of a project (validity, the calls of the artifact generator).
CREATE INDEX static_artifacts_project_idx ON static_artifacts (project_id);
-- The learner's reports and the failures to show an artifact, the only outcomes that change its validity.
CREATE INDEX artifact_events_project_outcome_idx ON artifact_events (project_id, kind) WHERE kind IN ('report', 'browser_failure');
-- Requests to proceed to the next node.
CREATE INDEX project_events_next_node_idx ON project_events (project_id) WHERE event_type = 'next_node_requested';
-- The calls of the roadmap generations and of the performance proposals of a project.
CREATE INDEX roadmap_generation_runs_project_idx ON roadmap_generation_runs (project_id);
CREATE INDEX performance_proposal_runs_project_idx ON performance_proposal_runs (project_id);
