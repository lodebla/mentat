-- V14: the FSRS policies registered by `mentat update`. `fsrs-v1` is the policy every snapshot written so far names: ts-fsrs 6.0.0,
-- FSRS-7, the rule recall-rating-v1 and the library's default configuration (the same complete configuration those snapshots carry).
CREATE TABLE memory_policies (
  version text PRIMARY KEY,
  ordinal integer NOT NULL UNIQUE CHECK (ordinal >= 1),
  previous_version text REFERENCES memory_policies(version),
  library_version text NOT NULL,
  algorithm text NOT NULL,
  recall_rule_version text NOT NULL,
  configuration jsonb NOT NULL,
  -- NULL for fsrs-v1, in force since the start.
  registered_at timestamptz
);

INSERT INTO memory_policies (version, ordinal, previous_version, library_version, algorithm, recall_rule_version, configuration, registered_at)
VALUES ('fsrs-v1', 1, NULL, '6.0.0', 'FSRS-7', 'recall-rating-v1',
  '{"weights":[0.1104,2.2395,3.9221,11.7841,6.1686,0.6457,3.6807,1.9795,0,1.3826,0.7024,0.5999,0.8146,0.6398,1,1.3207,0.6707,3.8668,0.4416,0.0934,1.8631,0.6162,1.0869,0.1567,0.0801,0.2421,0.9464,0.1433,0.7145,0,0.5667,0.3734,0.5333,0.3048],"fractionalDays":true,"desiredRetention":{"1":0.9,"2":0.9,"3":0.9,"4":0.9},"enableFuzz":false,"maximumInterval":36500,"clearStatsOnForget":true,"enableShortTerm":true,"learningSteps":["1m","10m"],"relearningSteps":["10m"],"graduatingInterval":1,"allowModelOverride":true}'::jsonb,
  NULL);

-- The policy a project's memory is computed with; its migration (one transaction, fact `memory_policy_migrated`) moves it.
ALTER TABLE projects ADD COLUMN memory_policy_version text NOT NULL DEFAULT 'fsrs-v1' REFERENCES memory_policies(version);

-- A project created after a registration starts on the active policy: it has nothing to migrate.
CREATE FUNCTION projects_active_memory_policy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.memory_policy_version := (SELECT version FROM memory_policies ORDER BY ordinal DESC LIMIT 1);
  RETURN NEW;
END;
$$;
CREATE TRIGGER projects_active_memory_policy BEFORE INSERT ON projects FOR EACH ROW EXECUTE FUNCTION projects_active_memory_policy();

ALTER TABLE review_plans DROP CONSTRAINT review_plans_trigger_check;
ALTER TABLE review_plans ADD CONSTRAINT review_plans_trigger_check CHECK (trigger IN ('new_day', 'facts_changed', 'duration_changed', 'reentry', 'reentry_distribution', 'policy_migration'));
