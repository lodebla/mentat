ALTER TABLE tutor_turns ADD COLUMN stopped_by_learner boolean NOT NULL DEFAULT false;
ALTER TABLE tutor_entries ADD COLUMN delivery_status text NOT NULL DEFAULT 'delivered' CHECK (delivery_status IN ('queued', 'delivered'));
ALTER TABLE tutor_entries ADD COLUMN reply_to_entry_id uuid REFERENCES tutor_entries(id) ON DELETE SET NULL;
ALTER TABLE tutor_entries ADD COLUMN stopped_by_learner boolean NOT NULL DEFAULT false;
ALTER TABLE tutor_entries ADD CONSTRAINT tutor_entries_stopped_check CHECK (NOT stopped_by_learner OR interrupted);
CREATE INDEX tutor_entries_queued_session ON tutor_entries (session_id, seq) WHERE delivery_status = 'queued';
