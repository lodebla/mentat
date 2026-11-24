-- V10: the learner's «se… allora» plan, asked once at the start of the first study session. One row per learner once the box was
-- shown or a choice made: `presented_at` records the one presentation, «Salva» keeps the plan's own words (the completion of «Quando
-- ___, faccio le review»), «Non ora» keeps no text. No row means neither, which is how every account before V10 reads. The text lives
-- only here: the command log keeps a keyed fingerprint of the current plan only, and the row goes with the account or with
-- `mentat erase --return-plan`.
CREATE TABLE learner_return_plans (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  presented_at timestamptz,
  decision text CHECK (decision IN ('saved', 'declined')),
  plan_text text CHECK (plan_text IS NULL OR char_length(plan_text) BETWEEN 1 AND 200),
  updated_at timestamptz NOT NULL,
  CHECK ((decision IS NOT DISTINCT FROM 'saved') = (plan_text IS NOT NULL))
);

-- The instance's key for fingerprints of learner text in the command log: a fingerprint can be compared by a retry, never reversed
-- with a dictionary from the log alone.
CREATE TABLE instance_fingerprint_key (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  key bytea NOT NULL CHECK (octet_length(key) = 32)
);
