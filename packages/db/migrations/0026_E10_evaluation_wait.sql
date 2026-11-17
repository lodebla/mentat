-- E10: end of the current interactive wait after a certain rejection, shown as «nuovo tentativo tra N s».
ALTER TABLE exercise_evaluation_runs ADD COLUMN retry_at timestamptz;
