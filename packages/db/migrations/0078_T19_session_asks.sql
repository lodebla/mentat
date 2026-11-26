-- T19: the closure card reads the Tutor's open questions of one session; the session's asks are found by index, not by a scan.
CREATE INDEX tutor_entries_session_asks_idx ON tutor_entries (session_id, seq) WHERE action = 'ask';
