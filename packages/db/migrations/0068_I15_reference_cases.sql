-- I15: the controlled reference set of the Reviewer (§9). A case enters the review queue from a prepared answer of the author, a
-- contestation or a random sample of real verdicts; it becomes a reference only with a validated label of a domain expert who does
-- not write the Reviewer prompt. Real material stays where it is (administration, evidence, contestation) and an erasure removes the
-- case with it; only the author's prepared cases keep their texts here. No HTTP surface: the operator CLI is the process.
CREATE TABLE reference_cases (
  id uuid PRIMARY KEY,
  source text NOT NULL CHECK (source IN ('prepared', 'contestation', 'sample')),
  account_id uuid REFERENCES accounts(id) ON DELETE CASCADE,
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  exercise_id uuid REFERENCES exercise_administrations(id) ON DELETE CASCADE,
  evidence_id uuid UNIQUE REFERENCES exercise_evidences(id) ON DELETE CASCADE,
  contestation_event_id uuid UNIQUE REFERENCES evidence_contestations(event_id) ON DELETE CASCADE,
  -- The author's case: question, target, criteria, reference answer, answer and proposed category.
  prepared jsonb CHECK (prepared IS NULL OR jsonb_typeof(prepared) = 'object'),
  sample_seed text,
  admitted_at timestamptz NOT NULL,
  CHECK ((source = 'prepared') = (prepared IS NOT NULL)),
  CHECK (source = 'prepared' OR (account_id IS NOT NULL AND project_id IS NOT NULL AND exercise_id IS NOT NULL AND evidence_id IS NOT NULL)),
  CHECK ((source = 'contestation') = (contestation_event_id IS NOT NULL)),
  CHECK ((source = 'sample') = (sample_seed IS NOT NULL))
);
CREATE INDEX reference_cases_admitted_idx ON reference_cases (admitted_at, id);
-- The same prepared case and the same sample seed are admitted once: the commands are repeatable.
CREATE UNIQUE INDEX reference_cases_prepared_key ON reference_cases (md5(prepared::text)) WHERE prepared IS NOT NULL;
CREATE INDEX reference_cases_sample_seed_idx ON reference_cases (sample_seed) WHERE sample_seed IS NOT NULL;

-- Whoever writes the Reviewer prompt: never a labeler.
CREATE TABLE reviewer_prompt_authors (
  person text PRIMARY KEY CHECK (length(btrim(person)) BETWEEN 1 AND 120),
  declared_at timestamptz NOT NULL
);

-- One human evaluation of a case; the latest one (highest `seq`) counts. `human_outcome` is derived by the engine with the product rule.
CREATE TABLE reference_case_labels (
  id uuid PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  case_id uuid NOT NULL REFERENCES reference_cases(id) ON DELETE CASCADE,
  labeler text NOT NULL CHECK (length(btrim(labeler)) BETWEEN 1 AND 120),
  category text NOT NULL CHECK (category IN ('concise_correct', 'paraphrase', 'fluent_wrong', 'conceptual_error', 'pass_partial_boundary', 'manipulation')),
  validation jsonb NOT NULL,
  criteria jsonb NOT NULL,
  flags jsonb NOT NULL,
  human_outcome text NOT NULL CHECK (human_outcome IN ('pass', 'partial', 'fail')),
  validated boolean NOT NULL,
  labeled_at timestamptz NOT NULL
);
CREATE INDEX reference_case_labels_case_idx ON reference_case_labels (case_id, seq DESC);

-- A published, versioned set: the validated references at publication time.
CREATE TABLE reference_sets (
  id uuid PRIMARY KEY,
  version integer NOT NULL UNIQUE CHECK (version >= 1),
  composition jsonb NOT NULL,
  published_at timestamptz NOT NULL
);
CREATE TABLE reference_set_cases (
  set_id uuid NOT NULL REFERENCES reference_sets(id) ON DELETE CASCADE,
  case_id uuid NOT NULL REFERENCES reference_cases(id) ON DELETE CASCADE,
  label_id uuid NOT NULL REFERENCES reference_case_labels(id) ON DELETE CASCADE,
  PRIMARY KEY (set_id, case_id)
);

-- An approved Reviewer verification uses the set published when it was accepted; null before any set or for other roles.
ALTER TABLE model_verifications ADD COLUMN reference_set_id uuid REFERENCES reference_sets(id);
ALTER TABLE model_verifications ADD COLUMN reference_case_count integer CHECK (reference_case_count IS NULL OR reference_case_count >= 0);

-- The Reviewer's grade of each case of the set in one verification. No texts and no foreign key to the case: an erased case leaves
-- only its outcome here, and the results of a verification stay readable. `unavailable`: the case was still in the set but no longer
-- admissible or authorized when the verification reached it, so it was not sent (`reason`: the exclusion or `no_authorization`).
CREATE TABLE reviewer_reference_results (
  verification_id uuid NOT NULL REFERENCES model_verifications(id) ON DELETE CASCADE,
  case_id uuid NOT NULL,
  category text NOT NULL,
  human_outcome text NOT NULL CHECK (human_outcome IN ('pass', 'partial', 'fail')),
  reviewer_outcome text CHECK (reviewer_outcome IN ('pass', 'partial', 'fail')),
  status text NOT NULL CHECK (status IN ('evaluated', 'invalid_verdict', 'unevaluable', 'unavailable')),
  reason text CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 64),
  completed_at timestamptz NOT NULL,
  PRIMARY KEY (verification_id, case_id),
  CHECK ((status = 'evaluated') = (reviewer_outcome IS NOT NULL)),
  CHECK ((status = 'unavailable') = (reason IS NOT NULL))
);
