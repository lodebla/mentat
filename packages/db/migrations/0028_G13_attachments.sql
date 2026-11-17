-- Text attachments: immutable originals stored once per content in the shared repository_contents table,
-- so they use the same pg_trgm index as the repository copy (G03/G09).
CREATE TABLE project_attachments (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  message_entry_id uuid NOT NULL,
  command_id uuid NOT NULL,
  position integer NOT NULL CHECK (position >= 0),
  name text NOT NULL,
  logical_path text NOT NULL,
  digest text NOT NULL,
  byte_size integer NOT NULL CHECK (byte_size >= 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'deleted')),
  sent_at timestamptz NOT NULL,
  archived_at timestamptz,
  deleted_at timestamptz,
  UNIQUE (project_id, logical_path),
  UNIQUE (command_id, position),
  FOREIGN KEY (account_id, digest) REFERENCES repository_contents(account_id, digest)
);
CREATE INDEX project_attachments_project_idx ON project_attachments (project_id, sent_at, position);

-- Permanent fact: set by the first accepted attachment, never cleared by archive or deletion.
ALTER TABLE projects ADD COLUMN first_attachment_at timestamptz;
