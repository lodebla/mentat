-- FIX2V04: the plan versions 0053 left unmarked are history, not work. Before 0053 a version was published only on its own day and only
-- while it was the learner's current one: the days of V03 have no fact at all, and a superseded version, or one of a day already gone,
-- was never going to get one. Those are marked published as they stand; only the learner's latest version of today, if a stop left it
-- without its facts, is still the one a later read completes.
UPDATE review_plans p SET facts_published_at = p.calculated_at
WHERE p.facts_published_at IS NULL
  AND (p.version < (SELECT max(l.version) FROM review_plans l WHERE l.account_id = p.account_id)
       OR p.plan_day < (now() AT TIME ZONE p.time_zone)::date);
