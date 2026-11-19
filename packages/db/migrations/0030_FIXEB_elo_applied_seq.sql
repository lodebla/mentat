-- The current Elo state of a target/level is the update applied last, not the one of the most recent answer or
-- administration: a late explicit retry can apply an update after later evaluations. The applied order is the
-- sequence of the evaluation fact committed together with the update.
ALTER TABLE exercise_administrations ADD COLUMN elo_applied_seq bigint;
UPDATE exercise_administrations administration
SET elo_applied_seq = (
  SELECT min(event.seq) FROM project_events event
  WHERE event.project_id = administration.project_id
    AND event.event_type = 'exercise_evaluation_completed'
    AND event.refs->>'exerciseId' = administration.id::text
)
WHERE administration.elo_update IS NOT NULL;
