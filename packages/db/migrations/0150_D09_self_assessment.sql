ALTER TABLE projects ADD COLUMN score_predictions boolean NOT NULL DEFAULT false;

ALTER TABLE exercise_administrations
  ADD COLUMN confidence_missing text CHECK (
    confidence_missing IS NULL OR (confidence IS NULL AND answer IS NOT NULL AND
      (confidence_missing = 'not_asked' OR (confidence_missing IN ('skip', 'cannot_say') AND (answer->>'kind' = 'answer') IS TRUE)))),
  DROP CONSTRAINT exercise_administrations_difficulty_skip_reason_check,
  ADD CONSTRAINT exercise_administrations_difficulty_skip_reason_check
    CHECK (difficulty_skip_reason IN ('cannot_say', 'dont_know', 'skip', 'not_asked', 'superseded'));

WITH released AS (
  UPDATE exercise_administrations
     SET difficulty_status = 'skipped', difficulty_skip_reason = 'superseded', difficulty_reported_at = now(), version = version + 1
   WHERE difficulty_status = 'pending' AND confidence IS NOT NULL
   RETURNING id
)
UPDATE work_items SET status = 'accepted' FROM released
 WHERE work_items.exercise_id = released.id AND work_type = 'evaluate_exercise' AND status = 'blocked';

CREATE FUNCTION protect_exercise_self_assessment() RETURNS trigger AS $$
DECLARE
  question text := NEW.selection_decision->>'selfAssessment';
  has_report boolean := NEW.confidence IS NOT NULL OR (NEW.confidence_missing IN ('skip', 'cannot_say')) IS TRUE;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.selection_decision->'selfAssessment' IS DISTINCT FROM OLD.selection_decision->'selfAssessment' THEN
      RAISE EXCEPTION 'the assigned question is immutable';
    END IF;
    IF OLD.answer IS NOT NULL THEN
      IF NEW.confidence IS DISTINCT FROM OLD.confidence OR NEW.confidence_missing IS DISTINCT FROM OLD.confidence_missing THEN
        RAISE EXCEPTION 'the submitted estimate is immutable';
      END IF;
      IF OLD.difficulty_status <> 'pending' THEN RETURN NEW; END IF;
    END IF;
  END IF;
  IF question = 'difficulty' AND has_report THEN
    RAISE EXCEPTION 'this exercise does not ask for a score estimate';
  END IF;
  IF question IS NOT NULL AND NEW.answer->>'kind' = 'answer' AND NOT has_report AND NEW.confidence_missing IS NULL THEN
    RAISE EXCEPTION 'an omitted estimate must remain distinguishable';
  END IF;
  IF (has_report OR (question = 'confidence' AND NEW.answer->>'kind' = 'answer') IS TRUE)
       <> (NEW.difficulty_skip_reason IS NOT DISTINCT FROM 'not_asked') THEN
    RAISE EXCEPTION 'an exercise can ask only one question';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER exercise_self_assessment_immutable
BEFORE INSERT OR UPDATE OF answer, confidence, confidence_missing, selection_decision, difficulty_skip_reason ON exercise_administrations
FOR EACH ROW EXECUTE FUNCTION protect_exercise_self_assessment();
