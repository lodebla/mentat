-- T24: the generators and the continuity summary are verified by scenario suites. A configuration of these roles verified by the
-- single technical check before T24 never ran its suite: it goes back to experimental, same configuration, still usable with the
-- warning, to be verified again (as 0050 did for the Tutor, the Reviewer and the solver). Unsuitable or limited ones keep their block
-- or their warning; classifications produced by a suite carry `classification` in their outcome and stay as they are.
UPDATE model_role_configurations
SET verification_status = 'experimental', verification_outcome = NULL
WHERE role IN ('roadmap_generator', 'exercise_generator', 'artifact_generator', 'continuity_summary')
  AND verification_status = 'verified'
  AND (verification_outcome IS NULL OR NOT verification_outcome ? 'classification');
