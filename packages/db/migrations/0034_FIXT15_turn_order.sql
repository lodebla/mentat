-- The order in which turns were created, exact even when two turns share a timestamp: a message queued behind a turn is answered
-- by the turn that takes it over (or a later one), never by the answer of the turn it waited for.
CREATE SEQUENCE tutor_turns_ordinal_seq;
ALTER TABLE tutor_turns ADD COLUMN ordinal bigint;
UPDATE tutor_turns t SET ordinal = ordered.position FROM (SELECT id, row_number() OVER (ORDER BY started_at, id) AS position FROM tutor_turns) ordered WHERE ordered.id = t.id;
SELECT setval('tutor_turns_ordinal_seq', COALESCE((SELECT max(ordinal) FROM tutor_turns), 0) + 1, false);
ALTER TABLE tutor_turns ALTER COLUMN ordinal SET DEFAULT nextval('tutor_turns_ordinal_seq'), ALTER COLUMN ordinal SET NOT NULL;
ALTER SEQUENCE tutor_turns_ordinal_seq OWNED BY tutor_turns.ordinal;
