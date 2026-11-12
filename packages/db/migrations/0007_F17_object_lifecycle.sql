CREATE TABLE object_lifecycle_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transition_order bigserial NOT NULL UNIQUE,
  project_id uuid NOT NULL,
  object_type text NOT NULL CHECK (object_type IN ('project', 'roadmap_concept', 'roadmap_target', 'source', 'attachment')),
  object_id text NOT NULL CHECK (length(object_id) BETWEEN 1 AND 200 AND object_id ~ '[^[:space:]]'),
  transition text NOT NULL CHECK (transition IN ('archived', 'restored')),
  command_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL
);

-- This restore register deliberately has no project/account foreign key so deletion does not erase it.
CREATE UNIQUE INDEX object_lifecycle_events_command_unique
  ON object_lifecycle_events (project_id, object_type, object_id, command_id, transition);
CREATE INDEX object_lifecycle_events_latest_idx
  ON object_lifecycle_events (project_id, object_type, object_id, transition_order);
