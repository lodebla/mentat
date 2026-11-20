-- Full-text search of the conversation log (the Tutor's `search_history`): the expression index serves the same
-- `to_tsvector('italian', text)` the query uses, over delivered entries only.
CREATE INDEX tutor_entries_text_search_idx ON tutor_entries USING gin (to_tsvector('italian', text))
  WHERE delivery_status = 'delivered' AND NOT interrupted;
