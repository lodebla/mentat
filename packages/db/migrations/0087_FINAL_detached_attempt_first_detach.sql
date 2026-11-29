-- FINAL (review I23, Spec 13): the trigger of 0084 emptied a detached attempt only once it was detached (`OLD.detached_at`), so the first
-- detachment itself (NULL → instant) relied on its writer to clear owner and contents. The rule now holds from the first detachment: any
-- update that leaves the row detached empties it, and a detached row stays detached at its first instant.
CREATE OR REPLACE FUNCTION provider_attempt_detached_stays_empty() RETURNS trigger AS $$
BEGIN
  IF OLD.detached_at IS NOT NULL OR NEW.detached_at IS NOT NULL THEN
    NEW.detached_at := COALESCE(OLD.detached_at, NEW.detached_at);
    NEW.verification_id := NULL; NEW.evaluation_run_id := NULL; NEW.performance_proposal_work_id := NULL; NEW.roadmap_generation_work_id := NULL;
    NEW.exercise_preparation_work_id := NULL; NEW.tutor_turn_id := NULL; NEW.artifact_id := NULL; NEW.verification_run_id := NULL;
    NEW.simulation_id := NULL; NEW.work_id := NULL; NEW.cycle_id := NULL;
    NEW.raw_output := NULL; NEW.partial_text := NULL; NEW.partial_text_at := NULL; NEW.trace := NULL; NEW.error_message := NULL;
    NEW.request_capabilities := NULL; NEW.roadmap_validation_issues := NULL; NEW.rejection_reason := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
