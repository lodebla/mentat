-- TZ: one time zone per account (IANA name), the only one: the review plan day and the reminders read it. NULL until the browser sends
-- its zone at first access or the learner chooses one; without it the plan day and the reminders count in UTC, as before.
ALTER TABLE accounts ADD COLUMN time_zone text CHECK (time_zone IS NULL OR (length(time_zone) BETWEEN 1 AND 64));

-- The reminder's zone moves to the account when it is an IANA name Postgres knows, in any letter case (the old command took
-- `europe/rome`, and the new route spells it `Europe/Rome`): the name is stored as Postgres spells it. The old command also took
-- offsets such as '+09:00', which Postgres reads with the opposite sign of ISO 8601, and names nobody knows: those stay unset, like
-- 'UTC', which is also the column's default, written for a learner who never sent a zone, so it cannot be told from a choice. An unset
-- account takes the browser's zone at its next access.
UPDATE accounts a SET time_zone = known.name
FROM learner_reminder_preferences p
CROSS JOIN LATERAL (
  SELECT n.name FROM pg_timezone_names n
  WHERE lower(n.name COLLATE "C") = lower(p.time_zone COLLATE "C")
    AND n.name ~ '^[A-Za-z][A-Za-z0-9_+/-]*$'
    AND n.name !~* '^(posix|right)/'
    AND lower(n.name COLLATE "C") NOT IN ('factory', 'localtime', 'posixrules')
  ORDER BY n.name COLLATE "C" LIMIT 1
) known
WHERE p.account_id = a.id
  AND lower(p.time_zone COLLATE "C") <> 'utc'
  AND length(p.time_zone) <= 64;

ALTER TABLE learner_reminder_preferences DROP COLUMN time_zone;
