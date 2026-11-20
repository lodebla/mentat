-- R10: a proposed roadmap patch is applied once, on confirmation; the applied patch keeps the structure it replaced.
ALTER TABLE roadmap_patch_proposals DROP CONSTRAINT roadmap_patch_proposals_status_check;
ALTER TABLE roadmap_patch_proposals ADD CONSTRAINT roadmap_patch_proposals_status_check CHECK (status IN ('pending', 'proposed', 'failed', 'applied'));
ALTER TABLE roadmap_patch_proposals
  ADD COLUMN applied_at timestamptz,
  ADD COLUMN applied_roadmap_version integer,
  ADD COLUMN applied_command_id uuid,
  ADD COLUMN previous_roadmap jsonb,
  ADD COLUMN previous_performances jsonb;
