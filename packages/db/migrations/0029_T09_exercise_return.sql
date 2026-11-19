-- The Tutor's `exercise` action owns the administration it starts: the outcome (or the technical failure)
-- of that administration starts exactly one Tutor turn. `trigger_key` makes redelivery idempotent.
ALTER TABLE tutor_turns ADD COLUMN exercise_id uuid REFERENCES exercise_administrations(id) ON DELETE CASCADE;
ALTER TABLE tutor_turns ADD COLUMN trigger_key text;
CREATE UNIQUE INDEX tutor_turns_trigger_key_idx ON tutor_turns (trigger_key) WHERE trigger_key IS NOT NULL;
ALTER TABLE exercise_administrations ADD COLUMN tutor_turn_id uuid REFERENCES tutor_turns(id) ON DELETE SET NULL;
