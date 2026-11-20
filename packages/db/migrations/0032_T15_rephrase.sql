-- «Riformula»: the learner choice and the explanation that answers it point to the original Tutor entry, which is never changed.
-- `rephrase_at` is the injected-clock instant of the choice: the recent-choices window counts from it.
ALTER TABLE tutor_entries ADD COLUMN rephrase_of uuid REFERENCES tutor_entries(id) ON DELETE CASCADE;
ALTER TABLE tutor_entries ADD COLUMN rephrase_choice text CHECK (rephrase_choice IN ('shorter', 'example', 'diagram', 'detailed'));
ALTER TABLE tutor_entries ADD COLUMN rephrase_at timestamptz;
ALTER TABLE tutor_entries ADD CONSTRAINT tutor_entries_rephrase_check CHECK (
  (rephrase_choice IS NULL) = (rephrase_at IS NULL)
  AND (rephrase_choice IS NULL OR (author = 'learner' AND rephrase_of IS NOT NULL))
  AND (rephrase_of IS NULL OR rephrase_choice IS NOT NULL OR (author = 'tutor' AND action = 'explain')));
CREATE INDEX tutor_entries_rephrase_window_idx ON tutor_entries (rephrase_at) WHERE rephrase_choice IS NOT NULL;
