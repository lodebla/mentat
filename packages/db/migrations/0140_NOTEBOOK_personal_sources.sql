ALTER TABLE tutor_entries ADD COLUMN from_notebook boolean NOT NULL DEFAULT false;

CREATE SEQUENCE notebook_revision AS integer;
CREATE TABLE notebook_sources (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version integer NOT NULL DEFAULT nextval('notebook_revision'),
  title text NOT NULL,
  format text NOT NULL,
  url text,
  body text NOT NULL,
  images jsonb NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX notebook_project ON notebook_sources(project_id, created_at);
CREATE UNIQUE INDEX notebook_personal_page ON notebook_sources(project_id) WHERE format = 'appunti';
CREATE INDEX notebook_private_project ON project_events(project_id) WHERE event_type = 'notebook_changed';

CREATE TABLE notebook_marks (
  id uuid PRIMARY KEY,
  source_id uuid NOT NULL REFERENCES notebook_sources(id) ON DELETE CASCADE,
  version integer NOT NULL,
  from_offset integer NOT NULL CHECK (from_offset >= 0),
  to_offset integer NOT NULL CHECK (to_offset > from_offset),
  quote text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('highlight','underline','note')),
  note text NOT NULL,
  note_terms tsvector,
  CHECK ((kind = 'note') = (note <> ''))
);
CREATE INDEX notebook_mark_source ON notebook_marks(source_id, from_offset);
CREATE INDEX notebook_note_search ON notebook_marks USING gin(note_terms) WHERE kind = 'note';

CREATE TABLE notebook_links (
  id uuid PRIMARY KEY,
  source_id uuid NOT NULL REFERENCES notebook_sources(id) ON DELETE CASCADE,
  version integer NOT NULL,
  from_offset integer NOT NULL CHECK (from_offset >= 0),
  to_offset integer NOT NULL CHECK (to_offset > from_offset),
  quote text NOT NULL,
  mark_id uuid REFERENCES notebook_marks(id) ON DELETE SET NULL,
  entry_id uuid REFERENCES tutor_entries(id) ON DELETE CASCADE,
  turn_id uuid REFERENCES tutor_turns(id) ON DELETE CASCADE,
  CHECK (num_nonnulls(entry_id, turn_id) = 1),
  UNIQUE(turn_id, source_id, version, from_offset, to_offset)
);
CREATE INDEX notebook_link_entry ON notebook_links(entry_id) WHERE entry_id IS NOT NULL;
CREATE INDEX notebook_link_source ON notebook_links(source_id);

CREATE TABLE notebook_chunks (
  source_id uuid NOT NULL REFERENCES notebook_sources(id) ON DELETE CASCADE,
  from_offset integer NOT NULL,
  to_offset integer NOT NULL,
  body text NOT NULL,
  terms tsvector NOT NULL,
  PRIMARY KEY(source_id, from_offset)
);
CREATE INDEX notebook_chunk_search ON notebook_chunks USING gin(terms);
