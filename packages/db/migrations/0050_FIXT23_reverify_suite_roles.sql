-- FIXT23: a Tutor, Reviewer or solver verified by the single technical check before T23 never ran its scenario suite.
-- It goes back to experimental: same configuration, still usable with the warning, to be verified again.
-- Classifications produced by a suite carry `classification` in their outcome and stay as they are.
UPDATE model_role_configurations
SET verification_status = 'experimental', verification_outcome = NULL
WHERE role IN ('tutor', 'reviewer', 'solver')
  AND verification_status = 'verified'
  AND (verification_outcome IS NULL OR NOT verification_outcome ? 'classification');
