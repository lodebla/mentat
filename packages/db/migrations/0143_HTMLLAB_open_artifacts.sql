-- HTML artifacts use the same generator, presentation session, reports and revision history as the catalog.
ALTER TABLE static_artifacts DROP CONSTRAINT static_artifacts_type_check;
ALTER TABLE static_artifacts ADD CONSTRAINT static_artifacts_type_check
  CHECK (type IN ('diagram','chart','interactive_chart','interactive','animation'));
