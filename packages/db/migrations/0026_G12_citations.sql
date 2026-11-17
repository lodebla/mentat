ALTER TABLE tutor_entries ADD COLUMN citations jsonb NOT NULL DEFAULT '[]'::jsonb;
