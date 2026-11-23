-- G17: «Aggiorna» is an import of the project's existing source. The row keeps the commit the project was on and the one it reached, so
-- the update view says «`main`: da `a1b2c3d` a `e4f5a6b`»; `up_to_date` is the same commit, with no new copy.
ALTER TABLE repository_imports ADD COLUMN purpose text NOT NULL DEFAULT 'import' CHECK (purpose IN ('import', 'update'));
ALTER TABLE repository_imports ADD COLUMN previous_commit text CHECK (previous_commit ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$');
ALTER TABLE repository_imports ADD COLUMN new_commit text CHECK (new_commit ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$');
ALTER TABLE repository_imports ADD CONSTRAINT repository_imports_update_commit_check CHECK (purpose = 'import' OR previous_commit IS NOT NULL);
ALTER TABLE repository_imports DROP CONSTRAINT repository_imports_status_check;
ALTER TABLE repository_imports ADD CONSTRAINT repository_imports_status_check
  CHECK (status IN ('accepted', 'running', 'awaiting_reference', 'completed', 'failed', 'redirect_required', 'replaced', 'cancelled', 'up_to_date'));
