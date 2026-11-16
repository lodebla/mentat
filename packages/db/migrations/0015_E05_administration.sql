ALTER TABLE exercise_administrations
  ADD COLUMN selection_decision jsonb,
  ADD COLUMN elo_prediction jsonb,
  ADD COLUMN elo_update jsonb;
