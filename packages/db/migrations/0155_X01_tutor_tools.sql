-- A local computation is not a source read. Keep only the host's ordered outcomes with the delivered message.
ALTER TABLE tutor_entries ADD COLUMN plugin_calls jsonb
  CHECK (plugin_calls IS NULL OR (author = 'tutor' AND NOT interrupted AND jsonb_typeof(plugin_calls) = 'array' AND jsonb_array_length(plugin_calls) > 0));
