-- A retired pool item is a fact next to the immutable item: the item, its versions and its evidences stay as they were.
-- One retirement per item and project: retirement is final, there is no reinstatement.
CREATE TABLE exercise_item_retirements (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_id text NOT NULL,
  work_id uuid NOT NULL REFERENCES exercise_preparations(work_id) ON DELETE CASCADE,
  reason text NOT NULL CHECK (reason IN ('revision_changed', 'contested', 'manual', 'source_archived')),
  note text,
  target_id text NOT NULL,
  target_revision text NOT NULL,
  level integer NOT NULL CHECK (level BETWEEN 1 AND 3),
  new_revision text,
  retired_at timestamptz NOT NULL,
  PRIMARY KEY (project_id, item_id),
  CHECK (reason <> 'manual' OR length(btrim(coalesce(note, ''))) > 0)
);
-- A replacement is an ordinary preparation that names the item it replaces; a retry names the failed replacement it repeats.
ALTER TABLE exercise_preparations ADD COLUMN replaces_item_id text;
ALTER TABLE exercise_preparations ADD COLUMN retry_of_work_id uuid REFERENCES exercise_preparations(work_id) ON DELETE CASCADE;
-- At most one automatic replacement per retired item, however many times the command or the delivery is repeated.
CREATE UNIQUE INDEX exercise_preparations_replacement_idx ON exercise_preparations(project_id, replaces_item_id) WHERE replaces_item_id IS NOT NULL AND retry_of_work_id IS NULL;
-- «Riprova generazione» repeats a failed replacement once.
CREATE UNIQUE INDEX exercise_preparations_replacement_retry_idx ON exercise_preparations(retry_of_work_id) WHERE retry_of_work_id IS NOT NULL;
