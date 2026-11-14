ALTER TABLE exercise_evaluation_runs
  ADD COLUMN reviewer_model_config_id text REFERENCES model_configurations(model_config_id);
