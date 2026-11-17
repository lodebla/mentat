ALTER TABLE tutor_turns ADD COLUMN confirmed_reads jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(confirmed_reads) = 'array');
