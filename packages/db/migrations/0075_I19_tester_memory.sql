-- I19: the tester view of memory reads a project's snapshots in event order and its evidences by project. The historical read of memory
-- (`/memory?atSeq=`) and the recall observations of every evaluation go by project too.
CREATE INDEX memory_snapshots_project_seq_idx ON memory_snapshots (project_id, event_seq);
CREATE INDEX exercise_evidences_project_idx ON exercise_evidences (project_id);
