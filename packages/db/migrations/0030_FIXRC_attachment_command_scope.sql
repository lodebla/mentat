-- Commands are identified by (account_id, command_id): the attachment position must be unique within that namespace,
-- not across every account of the instance.
ALTER TABLE project_attachments DROP CONSTRAINT project_attachments_command_id_position_key;
ALTER TABLE project_attachments ADD CONSTRAINT project_attachments_command_position_key UNIQUE (account_id, command_id, position);
