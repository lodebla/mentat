-- A prediction can lose its only choice when a presentation session is erased. Do not retain that fact.
ALTER VIEW available_library_material RENAME TO current_library_material;
CREATE VIEW available_library_material AS
SELECT m.* FROM current_library_material m
WHERE m.material_type <> 'predict' OR EXISTS (
  SELECT 1 FROM artifact_events e WHERE e.artifact_id=m.block_id AND e.kind='prediction_chosen'
);

-- All the visuals in a copied block carry its fingerprint. Removing the reporting session removes the exclusion too.
CREATE INDEX library_visual_by_source ON static_artifacts(project_id,copied_from_hash) WHERE copied_from_hash IS NOT NULL;
CREATE INDEX library_block_by_source ON tutor_blocks(project_id,copied_from_hash) WHERE copied_from_hash IS NOT NULL;
CREATE VIEW failed_library_copies AS
SELECT b.project_id,b.copied_from_hash AS fingerprint FROM tutor_blocks b
WHERE b.copied_from_hash IS NOT NULL AND EXISTS (
  SELECT 1 FROM artifact_events e WHERE e.artifact_id=b.id AND e.kind IN ('report','browser_failure')
)
UNION ALL
SELECT a.project_id,a.copied_from_hash AS fingerprint FROM static_artifacts a
WHERE a.copied_from_hash IS NOT NULL AND EXISTS (
  SELECT 1 FROM artifact_events e WHERE e.chart_id=a.id AND e.kind IN ('report','browser_failure')
);
