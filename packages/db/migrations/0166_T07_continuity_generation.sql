-- An earlier summary can finish after this chat has been resumed and suspended again.
ALTER TABLE continuity_summary_requests ADD COLUMN generation integer NOT NULL DEFAULT 1;
