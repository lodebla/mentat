-- Personal settings belong to a project, not to the public roadmap. No row means the learner has not changed the defaults.
CREATE TABLE study_preferences (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  waiting_enabled boolean NOT NULL,
  minutes smallint NOT NULL CHECK (minutes IN (5,15,30)),
  technique text, experiment_id uuid,
  updated_at timestamptz NOT NULL
);
CREATE TABLE study_check_ins (
  session_id uuid NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  concept_id text NOT NULL, confused_with text,
  prediction smallint CHECK (prediction BETWEEN 1 AND 3),
  reflection text CHECK (reflection IN ('clear','uncertain','stuck')),
  version integer NOT NULL CHECK (version > 0),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (session_id, concept_id),
  CHECK (concept_id <> confused_with)
);
CREATE INDEX study_check_ins_project_idx ON study_check_ins(project_id, updated_at DESC);
-- A suggestion counts only on a delivered Tutor entry. Keep the treatment asked of the Tutor, never private messages here.
CREATE TABLE study_guidance (
  entry_id uuid PRIMARY KEY REFERENCES tutor_entries(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
  concept_id text NOT NULL,
  technique text NOT NULL, hint_level smallint NOT NULL CHECK (hint_level BETWEEN 0 AND 5),
  experiment_id uuid,
  suggested_at timestamptz NOT NULL
);
CREATE INDEX study_guidance_scope_idx ON study_guidance(project_id,session_id,concept_id,suggested_at DESC);
-- Confidence is a forecast at submission time, not part of the content scored by the Reviewer.
ALTER TABLE exercise_administrations ADD COLUMN confidence smallint CHECK (
  confidence IS NULL OR (confidence BETWEEN 0 AND 100 AND (answer->>'kind' = 'answer') IS TRUE)
);
