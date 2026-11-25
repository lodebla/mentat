-- I18: the personal reading reads the project's share of each day's plan as it stood that day (never the superseded proposals) and the
-- starts of its sessions. Both reads go by project, bounded by the period's days or by the project's own sessions.
CREATE INDEX reviews_project_day_live ON reviews (project_id, plan_day) WHERE mode = 'ordinary' AND status <> 'superseded';
CREATE INDEX project_events_session_switched_idx ON project_events (project_id, occurred_at) WHERE event_type = 'session_switched';
