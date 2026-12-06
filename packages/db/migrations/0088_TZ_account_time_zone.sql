-- TZ: one time zone per account (IANA name), the only one: the review plan day and the reminders read it. NULL until the browser sends
-- its zone at first access or the learner chooses one; without it the plan day and the reminders count in UTC, as before.
ALTER TABLE accounts ADD COLUMN time_zone text CHECK (time_zone IS NULL OR (length(time_zone) BETWEEN 1 AND 64));

-- The reminder's zone moves to the account, only when it passes what `PUT /api/account/time-zone` accepts (`storableTimeZone`): an IANA
-- name, spelled as Postgres knows it (exact case), never an offset. The old command also took offsets such as '+09:00', which Postgres
-- reads with the opposite sign of ISO 8601, and any spelling the runtime accepted: those stay unset, like 'UTC', which is also the
-- column's default, written for a learner who never sent a zone, so it cannot be told from a choice. An unset account takes the
-- browser's zone at its next access.
UPDATE accounts a SET time_zone = p.time_zone
FROM learner_reminder_preferences p
WHERE p.account_id = a.id
  AND p.time_zone <> 'UTC'
  AND length(p.time_zone) <= 64
  AND p.time_zone ~ '^[A-Za-z][A-Za-z0-9_+/-]*$'
  AND p.time_zone !~ '^(posix|right)/'
  AND p.time_zone NOT IN ('Factory', 'localtime', 'posixrules')
  AND EXISTS (SELECT 1 FROM pg_timezone_names n WHERE n.name = p.time_zone);

ALTER TABLE learner_reminder_preferences DROP COLUMN time_zone;

-- A plan dated in UTC only because its account had no zone yet: once the zone is known it gives way to the learner's date instead of
-- being kept across the change (`reviewPlanDay`). Every plan before TZ is such a plan; later ones say so when they are written.
ALTER TABLE review_plans ADD COLUMN default_time_zone boolean NOT NULL DEFAULT true;
ALTER TABLE review_plans ALTER COLUMN default_time_zone SET DEFAULT false;
