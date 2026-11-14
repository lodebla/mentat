ALTER TABLE repository_imports DROP CONSTRAINT repository_imports_status_check;
ALTER TABLE repository_imports ADD CONSTRAINT repository_imports_status_check CHECK (status IN ('accepted', 'running', 'awaiting_reference', 'completed', 'failed', 'redirect_required', 'replaced', 'cancelled'));
