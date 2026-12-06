-- TZ: one time zone per account (IANA name), the only one: the review plan day and the reminders read it. NULL until the browser sends
-- its zone at first access or the learner chooses one; without it the plan day and the reminders count in UTC, as before.
ALTER TABLE accounts ADD COLUMN time_zone text CHECK (time_zone IS NULL OR (length(time_zone) BETWEEN 1 AND 64));

-- The reminder's zone moves to the account. 'UTC' is also the column's default, written for a learner who never sent a zone, so it
-- cannot be told from a choice: it stays unset (the same UTC until the browser sends its zone), every other stored zone is kept.
UPDATE accounts a SET time_zone = p.time_zone
FROM learner_reminder_preferences p
WHERE p.account_id = a.id AND p.time_zone <> 'UTC';

ALTER TABLE learner_reminder_preferences DROP COLUMN time_zone;
