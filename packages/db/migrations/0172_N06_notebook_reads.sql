-- An earlier Tutor link with no mark may be either a search or a selected picture. Do not guess.
ALTER TABLE notebook_links
  DROP CONSTRAINT notebook_links_turn_id_source_id_version_from_offset_to_off_key,
  ADD COLUMN via text CHECK (via IS NULL OR (turn_id IS NOT NULL AND via IN ('selection', 'search', 'note'))),
  ADD COLUMN note_position integer,
  ADD COLUMN note_length integer,
  ADD CHECK ((note_position IS NULL AND note_length IS NULL) OR
    (via IS NOT DISTINCT FROM 'note' AND note_position IS NOT NULL AND note_position > 0 AND note_length IS NOT NULL AND note_length > 0));

-- Keep the fact that a note was read, never a second copy of its text. Earlier excerpts are unknown.
UPDATE notebook_links SET via = 'note' WHERE mark_id IS NOT NULL AND turn_id IS NOT NULL;

-- A second note at the same place is a separate reading. Detaching two notes must never collide.
CREATE UNIQUE INDEX notebook_read_passage ON notebook_links(turn_id, source_id, version, from_offset, to_offset, via)
  WHERE turn_id IS NOT NULL AND via IS DISTINCT FROM 'note';
CREATE UNIQUE INDEX notebook_read_note ON notebook_links(mark_id, turn_id, note_position, note_length)
  WHERE mark_id IS NOT NULL;
