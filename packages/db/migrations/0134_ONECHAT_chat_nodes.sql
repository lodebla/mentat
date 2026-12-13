-- ONECHAT (D15-D17): a study session is a chat whose node (`learning_sessions.node_id`) is its current node and can change. Every Tutor
-- turn keeps the node it started on, so that a change of node while it runs cannot move its validation; every entry keeps the node it
-- belongs to: the node of its turn. The preparation conversation has no node, nor do its turns and entries.
ALTER TABLE tutor_turns ADD COLUMN node_id text;
ALTER TABLE tutor_entries ADD COLUMN node_id text;

-- Existing study chats were on one node each. A review moved its node with its items and the node of its earlier turns is not recorded:
-- its turns and entries stay without a node (readers fall back to the session's node), never labelled with its last item's.
UPDATE tutor_turns t SET node_id = s.node_id FROM learning_sessions s WHERE s.id = t.session_id AND s.node_id IS NOT NULL AND s.kind = 'study';
UPDATE tutor_entries e SET node_id = s.node_id FROM learning_sessions s WHERE s.id = e.session_id AND s.node_id IS NOT NULL AND s.kind = 'study';

-- Written by the database, whatever inserts the row: a turn starts on the current node of its session, an entry belongs to the node of its turn.
CREATE FUNCTION tutor_turn_node() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.node_id IS NULL THEN
    NEW.node_id := (SELECT node_id FROM learning_sessions WHERE id = NEW.session_id);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tutor_turns_node BEFORE INSERT ON tutor_turns FOR EACH ROW EXECUTE FUNCTION tutor_turn_node();

CREATE FUNCTION tutor_entry_node() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.node_id IS NULL THEN
    NEW.node_id := (SELECT node_id FROM tutor_turns WHERE id = NEW.turn_id);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tutor_entries_node BEFORE INSERT ON tutor_entries FOR EACH ROW EXECUTE FUNCTION tutor_entry_node();

-- A change of node inside a chat, by the learner (map, side panel, «Prossimo nodo», «Parti da qui») or by the Tutor's `open_node`: the
-- point of the log where a new section starts, numbered like the entries. `previous_node_id` is the node the chat left.
CREATE TABLE tutor_node_changes (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  node_id text NOT NULL,
  previous_node_id text NOT NULL,
  changed_by text NOT NULL CHECK (changed_by IN ('learner', 'tutor')),
  turn_id uuid REFERENCES tutor_turns(id) ON DELETE SET NULL,
  changed_at timestamptz NOT NULL,
  UNIQUE (project_id, seq)
);
CREATE INDEX tutor_node_changes_session ON tutor_node_changes (session_id, seq);

-- The Tutor's message that opens another node of the map.
ALTER TABLE tutor_entries DROP CONSTRAINT tutor_entries_action_check;
ALTER TABLE tutor_entries ADD CONSTRAINT tutor_entries_action_check CHECK (action IN ('ask', 'explain', 'artifact', 'exercise', 'open_node'));
