CREATE EXTENSION IF NOT EXISTS pg_trgm;

ALTER TABLE repository_contents ADD COLUMN search_text text NOT NULL DEFAULT '';
UPDATE repository_contents SET search_text = convert_from(content, 'UTF8');

CREATE FUNCTION repository_content_search_text() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.search_text := convert_from(NEW.content, 'UTF8');
  RETURN NEW;
END;
$$;
CREATE TRIGGER repository_content_search_text
  BEFORE INSERT OR UPDATE OF content ON repository_contents
  FOR EACH ROW EXECUTE FUNCTION repository_content_search_text();
CREATE INDEX repository_contents_search_trgm_idx ON repository_contents USING gin (search_text gin_trgm_ops);
