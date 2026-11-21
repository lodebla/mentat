-- E18: after two consecutive contestations in one replacement lineage the problem is the target, not the item. The target × revision ×
-- level is marked «target da rivedere» once, with the chain (items and reasons), and no automatic replacement is queued for it any more.
-- A new target revision (roadmap patch) is a different key: the correction path starts clean there.
CREATE TABLE target_reviews (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  target_id text NOT NULL,
  target_revision text NOT NULL,
  level integer NOT NULL CHECK (level BETWEEN 1 AND 3),
  chain jsonb NOT NULL,
  event_id uuid NOT NULL,
  marked_at timestamptz NOT NULL,
  PRIMARY KEY (project_id, target_id, target_revision, level)
);
