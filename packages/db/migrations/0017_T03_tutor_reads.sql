ALTER TABLE tutor_turns ADD COLUMN read_sources jsonb NOT NULL DEFAULT '[]'::jsonb;
