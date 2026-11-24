-- G20: «Impara Mentat» follows the installed build. The worker records the build it read at startup (one row, replaced at every start),
-- so web and worker declare the same installed version; an import that aligns a project to a build carries the build version, and so
-- does the copy it installs: the version the learner is studying is the one of the build that produced the current copy (null for a
-- copy the learner chose by hand, and for the copies imported before G20).
CREATE TABLE installed_mentat_build (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  repository_url text NOT NULL,
  commit_id text CHECK (commit_id ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$'),
  version text NOT NULL,
  recorded_at timestamptz NOT NULL
);

ALTER TABLE repository_imports ADD COLUMN build_version text CHECK (length(build_version) BETWEEN 1 AND 200);
ALTER TABLE repository_snapshots ADD COLUMN build_version text CHECK (length(build_version) BETWEEN 1 AND 200);
