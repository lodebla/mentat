-- The «Impara Mentat» project of an account. It holds no learner content: only whether the project follows the installed version.
CREATE TABLE learn_mentat_projects (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  follows_installed_version boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL
);
