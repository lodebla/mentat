ALTER TABLE tutor_entries DROP CONSTRAINT tutor_entries_check1;
ALTER TABLE tutor_entries ADD CONSTRAINT tutor_entries_isolated_exchange CHECK (
  teach_back IS NULL OR (
    jsonb_typeof(teach_back) = 'object'
    AND reply_to_entry_id IS NULL AND rephrase_of IS NULL AND NOT from_notebook
    AND NOT reply_confirmed AND question IS NULL AND question_outcome IS NULL
    AND CASE WHEN author = 'learner' THEN
      CASE WHEN teach_back->>'strategy' = 'socratic' THEN
        teach_back - 'strategy' - 'point' = '{}'::jsonb
        AND CASE WHEN jsonb_typeof(teach_back->'point') = 'object' THEN
          (teach_back->'point') - 'questionEntryId' = '{}'::jsonb
          AND (jsonb_typeof(teach_back->'point'->'questionEntryId') = 'string') IS TRUE
        ELSE (teach_back->>'point' IN ('node','topic')) IS TRUE END
      ELSE
        teach_back - 'topic' - 'strategy' = '{}'::jsonb
        AND (NOT teach_back ? 'topic' OR jsonb_typeof(teach_back->'topic') = 'string')
        AND (NOT teach_back ? 'strategy' OR (teach_back->>'strategy' IN ('spiega','critico','allievo')) IS TRUE)
      END
    ELSE
      action IS NOT DISTINCT FROM 'explain' AND cardinality(covered_target_ids) = 0
      AND (teach_back->>'entryId') IS NOT NULL
      AND CASE WHEN teach_back->>'role' = 'socratic' THEN
        teach_back - 'entryId' - 'role' - 'conceptId' - 'questionSeq' = '{}'::jsonb
        AND (NOT teach_back ? 'questionSeq' OR (jsonb_typeof(teach_back->'questionSeq') = 'number'
          AND teach_back->>'questionSeq' ~ '^[1-9][0-9]*$'))
        AND (jsonb_typeof(teach_back->'conceptId') IN ('string', 'null')) IS TRUE
      ELSE
        teach_back - 'entryId' - 'role' = '{}'::jsonb
        AND (teach_back->>'role' IN ('spiega','critico','allievo')) IS TRUE
      END
    END)
);
