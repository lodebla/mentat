ALTER TABLE tutor_turns ADD COLUMN activity_technique text CHECK (activity_technique IN (
  'retrieval', 'spacing', 'self_explanation', 'contrast', 'prediction',
  'example', 'analogy', 'diagram', 'application', 'interleaving'
));
