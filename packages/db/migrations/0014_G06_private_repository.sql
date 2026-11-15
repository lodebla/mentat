ALTER TABLE repository_imports ADD COLUMN private boolean NOT NULL DEFAULT false;
ALTER TABLE repository_sources ADD COLUMN private boolean NOT NULL DEFAULT false;
