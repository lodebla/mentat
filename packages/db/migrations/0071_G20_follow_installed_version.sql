-- G20: «Impara Mentat» follows the installed build. The worker records the build it read at startup (one row, replaced at every start),
-- so web and worker declare the same installed version; an import that aligns a project to a build carries the build version, and so
-- does the copy it installs: the version the learner is studying is the one of the build that produced the current copy (null for a
-- copy the learner chose by hand, and for the copies imported before G20).
-- `problem`: a build that cannot be followed for what it is (a repository URL that cannot be imported, a commit that is not an id),
-- declared to the learner instead of passing for a build without commit.
CREATE TABLE installed_mentat_build (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  repository_url text NOT NULL,
  commit_id text CHECK (commit_id ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$'),
  version text NOT NULL,
  problem text CHECK (problem IN ('invalid_repository_url', 'invalid_commit')),
  recorded_at timestamptz NOT NULL
);

ALTER TABLE repository_imports ADD COLUMN build_version text CHECK (length(build_version) BETWEEN 1 AND 200);
-- The update the worker accepts at startup is background work; the learner's «Riprova» and «Segui la versione installata» are not.
ALTER TABLE repository_imports ADD COLUMN automatic boolean NOT NULL DEFAULT false;
ALTER TABLE repository_snapshots ADD COLUMN build_version text CHECK (length(build_version) BETWEEN 1 AND 200);
