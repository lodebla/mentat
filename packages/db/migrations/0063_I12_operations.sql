-- I12: operations diagnostics. Why Mentat stopped an invocation is kept as a code that the technical retention never clears
-- (`error_message` is cleared after 90 days): the silence ceiling or a cancellation. Earlier stops are coded from the text they still
-- carry; a stop whose text is gone (or a Tutor stop before I12, which had none) stays without a code and is not read as silence.
ALTER TABLE provider_attempts ADD COLUMN stop_reason text CHECK (stop_reason IN ('silence', 'cancelled'));
UPDATE provider_attempts SET stop_reason = CASE WHEN error_message ILIKE '%silence limit%' THEN 'silence' ELSE 'cancelled' END
  WHERE cause = 'stopped' AND error_message IS NOT NULL;

-- The diagnostics read one project: its jobs, works, Tutor turns and the invocations of its works.
CREATE INDEX provider_attempts_work_id_idx ON provider_attempts (work_id);
CREATE INDEX worker_executions_project_idx ON worker_executions (project_id, claimed_at);
CREATE INDEX work_items_project_idx ON work_items (project_id, work_type);
CREATE INDEX tutor_turns_project_idx ON tutor_turns (project_id, ordinal);
