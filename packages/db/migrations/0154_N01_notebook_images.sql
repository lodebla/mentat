-- Only an import has an identity. Commands have a different digest, which also includes title and import options.
ALTER TABLE notebook_sources ADD COLUMN content_digest text;
CREATE UNIQUE INDEX notebook_distinct_copy ON notebook_sources(project_id, content_digest) WHERE content_digest IS NOT NULL;

-- Keep ranges searchable without detoasting all the pixels whenever a chat opens. Offsets are UTF-16, exclusive at the end.
CREATE TABLE notebook_figures (
  source_id uuid NOT NULL REFERENCES notebook_sources(id) ON DELETE CASCADE,
  slot integer NOT NULL CHECK (slot >= 0),
  from_offset integer NOT NULL CHECK (from_offset >= 0),
  to_offset integer NOT NULL CHECK (to_offset > from_offset),
  label text NOT NULL,
  PRIMARY KEY (source_id, from_offset)
);
