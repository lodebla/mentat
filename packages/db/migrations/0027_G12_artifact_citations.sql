ALTER TABLE static_artifacts ADD COLUMN citations jsonb NOT NULL DEFAULT '[]'::jsonb;
