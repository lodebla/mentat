ALTER TABLE tutor_entries ADD COLUMN interrupted boolean NOT NULL DEFAULT false;
ALTER TABLE tutor_entries ADD CONSTRAINT tutor_entries_interrupted_check CHECK (NOT interrupted OR (author = 'tutor' AND action IS NULL));
