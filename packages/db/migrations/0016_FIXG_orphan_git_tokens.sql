-- Git tokens left behind by targeted project erasures performed before the erasure removed them.
DELETE FROM secret_credentials credential
WHERE credential.kind = 'git_token'
  AND NOT EXISTS (SELECT 1 FROM projects project WHERE project.id = credential.source_id)
  AND NOT EXISTS (SELECT 1 FROM repository_sources source WHERE source.id = credential.source_id);
