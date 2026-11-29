ALTER TABLE provider_attempts
  ADD COLUMN catalog_estimate_usd numeric CHECK (catalog_estimate_usd >= 0),
  ADD COLUMN provider_reported_usd numeric CHECK (provider_reported_usd >= 0);

UPDATE provider_attempts SET
  catalog_estimate_usd = CASE WHEN cost_provenance IN ('catalog_estimate', 'subscription_equivalent') THEN cost_usd END,
  provider_reported_usd = CASE WHEN cost_provenance = 'provider_reported' THEN cost_usd END;
