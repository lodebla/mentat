-- Previous grants did not specify a public vocabulary. Require the learner to make a new choice, including after a restore.
ALTER TABLE project_web_search ADD COLUMN public_terms text;
UPDATE project_web_search SET provider = NULL, version = version + 1 WHERE provider IS NOT NULL;
ALTER TABLE project_web_search ADD CONSTRAINT web_search_public_grant CHECK (
  (provider IS NULL) = (public_terms IS NULL) AND (public_terms IS NULL OR length(public_terms) BETWEEN 2 AND 960)
);
