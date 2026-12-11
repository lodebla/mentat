-- TAUGHT: the targets of its node a Tutor explanation, question or block covers, as the Tutor declared them (`targetIds` of `explain`, `ask`,
-- `artifact`; the server keeps only targets of the node). A delivered, uninterrupted entry that lists a target makes it covered: a study
-- exercise on a target that nothing covered is not administered. Entries written before have none.
ALTER TABLE tutor_entries ADD COLUMN covered_target_ids text[] NOT NULL DEFAULT '{}';
ALTER TABLE tutor_entries ADD CONSTRAINT tutor_entries_covered_targets_check
  CHECK (cardinality(covered_target_ids) = 0 OR (author = 'tutor' AND action IS NOT NULL AND action IN ('ask', 'explain', 'artifact')));
