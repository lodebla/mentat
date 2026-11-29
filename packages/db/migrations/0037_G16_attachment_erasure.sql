-- G16: an archived attachment is erased for good after its window. The row stays as the record of the erasure: id, name, dates;
-- the content digest goes (the row no longer points at a copy), and the deletion register learns the object type.
ALTER TABLE project_attachments ALTER COLUMN digest DROP NOT NULL;
ALTER TABLE project_attachments ADD CONSTRAINT project_attachments_deleted_keeps_no_content_check
  CHECK ((status = 'deleted') = (digest IS NULL) AND (status <> 'deleted' OR (deleted_at IS NOT NULL AND byte_size = 0)));
ALTER TABLE deletion_events DROP CONSTRAINT deletion_events_object_type_check;
ALTER TABLE deletion_events ADD CONSTRAINT deletion_events_object_type_check CHECK (object_type IN ('project', 'session', 'attachment'));
