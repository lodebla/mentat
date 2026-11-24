-- V10: the learner's «se… allora» plan, asked once at the start of the first study session. One row per learner once they chose:
-- «Salva» keeps the plan's own words (the completion of «Quando ___, faccio le review»), «Non ora» keeps no text. No row means no
-- choice yet, which is how every account before V10 reads. The text lives only here: the command log keeps a fingerprint of it, and
-- the row goes with the account or with `mentat erase --return-plan`.
CREATE TABLE learner_return_plans (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  decision text NOT NULL CHECK (decision IN ('saved', 'declined')),
  plan_text text CHECK (plan_text IS NULL OR char_length(plan_text) BETWEEN 1 AND 200),
  updated_at timestamptz NOT NULL,
  CHECK ((decision = 'saved') = (plan_text IS NOT NULL))
);
