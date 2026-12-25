ALTER TABLE tutor_entries ADD COLUMN teach_back jsonb CHECK (
  teach_back IS NULL OR (
  jsonb_typeof(teach_back) = 'object'
  AND reply_to_entry_id IS NULL AND rephrase_of IS NULL AND NOT from_notebook
  AND NOT reply_confirmed AND question IS NULL AND question_outcome IS NULL
  AND CASE WHEN author = 'learner' THEN
    teach_back - 'topic' - 'strategy' = '{}'::jsonb
    AND (NOT teach_back ? 'topic' OR jsonb_typeof(teach_back->'topic') = 'string')
    AND (NOT teach_back ? 'strategy' OR (teach_back->>'strategy' IN ('spiega','critico','allievo')) IS TRUE)
  ELSE
    action IS NOT DISTINCT FROM 'explain' AND cardinality(covered_target_ids) = 0
    AND teach_back - 'entryId' - 'role' = '{}'::jsonb AND (teach_back->>'entryId') IS NOT NULL
    AND (teach_back->>'role' IN ('spiega','critico','allievo')) IS TRUE
  END)
);

ALTER TABLE tutor_turns ADD COLUMN teach_back_entry_id uuid
  REFERENCES tutor_entries(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED
  CHECK (activity_technique IS NULL OR teach_back_entry_id IS NULL);
CREATE INDEX tutor_turns_teach_back ON tutor_turns(teach_back_entry_id) WHERE teach_back_entry_id IS NOT NULL;
