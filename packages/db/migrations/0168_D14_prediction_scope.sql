-- A project summary can contain the choice and result of a prediction from another chat,
-- including through the previous summary it extends. Keep the sources and rebuild on demand.
ALTER TABLE context_summaries DROP CONSTRAINT context_summaries_invalidation_reason_check;
ALTER TABLE context_summaries ADD CONSTRAINT context_summaries_invalidation_reason_check
  CHECK (invalidation_reason IN ('source_archived', 'source_deleted', 'prediction_scope'));

UPDATE context_summaries s SET invalidated_at = now(), invalidation_reason = 'prediction_scope'
WHERE s.kind = 'chat' AND s.invalidated_at IS NULL AND EXISTS (
  SELECT 1 FROM tutor_blocks b JOIN tutor_entries e ON e.id = b.entry_id
  JOIN artifact_events c ON c.artifact_id = b.id AND c.kind = 'prediction_chosen' AND c.presentation_session_id = b.session_id
  WHERE b.project_id = s.project_id AND b.type = 'predict' AND e.seq BETWEEN s.first_seq AND s.covered_seq
);
