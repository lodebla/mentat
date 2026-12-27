import type { Pool, PoolClient } from 'pg';
import type { LifecycleObjectType, ObjectLifecycleTransition } from '@mentat/contract';
import { closeContentCopiesOfArchivedProject } from './content-telemetry';

type Queryable = Pool | PoolClient;
export type LifecycleTransition = ObjectLifecycleTransition;

export interface ObjectLifecycleRecord {
  readonly eventId: string;
  readonly projectId: string;
  readonly objectType: LifecycleObjectType;
  readonly objectId: string;
  readonly transition: LifecycleTransition;
  readonly commandId: string;
  readonly occurredAt: Date;
}

interface ObjectLifecycleRow {
  id: string;
  project_id: string;
  object_type: LifecycleObjectType;
  object_id: string;
  transition: LifecycleTransition;
  command_id: string;
  occurred_at: Date;
}

function fromRow(row: ObjectLifecycleRow): ObjectLifecycleRecord {
  return {
    eventId: row.id,
    projectId: row.project_id,
    objectType: row.object_type,
    objectId: row.object_id,
    transition: row.transition,
    commandId: row.command_id,
    occurredAt: row.occurred_at,
  };
}

export async function readObjectLifecycleEvent(
  database: Queryable,
  input: { readonly projectId: string; readonly objectType: LifecycleObjectType; readonly objectId: string },
): Promise<ObjectLifecycleRecord | null> {
  const result = await database.query<ObjectLifecycleRow>(
    `SELECT id, project_id, object_type, object_id, transition, command_id, occurred_at
     FROM object_lifecycle_events
     WHERE project_id = $1 AND object_type = $2 AND object_id = $3
     ORDER BY transition_order DESC
     LIMIT 1`,
    [input.projectId, input.objectType, input.objectId],
  );
  const row = result.rows[0];
  return row ? fromRow(row) : null;
}

export const projectArchivedMessage = 'This project is archived: its history is kept, but it starts no new activity.';

/** A project command refused because the project is archived: the domain constraint, never a silent acceptance. */
export function projectArchivedConflict(projectId: string): {
  readonly kind: 'conflict'; readonly conflictType: 'project_archived'; readonly factId: string; readonly message: string;
} {
  return { kind: 'conflict', conflictType: 'project_archived', factId: projectId, message: projectArchivedMessage };
}

/** True when the latest lifecycle transition of the project is `archived`. Lock the project row first to serialize with the archive command. */
export async function isProjectArchived(database: Queryable, projectId: string): Promise<boolean> {
  return (await readObjectLifecycleEvent(database, { projectId, objectType: 'project', objectId: projectId }))?.transition === 'archived';
}

/**
 * In the archive transaction, under the project row lock: every work of the project still queued or running is closed, so no late
 * result (worker, provider, redelivered job, Tutor turn) can commit after it. A running import is cancelled as «Annulla» does, and
 * its worker is told to stop. Nothing of what is already persisted changes; no fact is recorded besides the archive itself.
 */
export async function invalidateWorkOfArchivedProject(client: PoolClient, projectId: string, now: Date): Promise<void> {
  const imports = await client.query<{ work_id: string }>(
    `UPDATE repository_imports SET status = 'cancelled', message = 'Interrotta dall’archiviazione del progetto', completed_at = $2, updated_at = $2
     WHERE project_id = $1 AND status IN ('accepted', 'running') RETURNING work_id`,
    [projectId, now],
  );
  await client.query(
    `UPDATE work_items SET status = 'completed', lease_token = NULL, completed_at = $2, outcome = '{"status":"cancelled","reason":"project_archived"}'::jsonb
     WHERE id = ANY($1::uuid[]) AND status IN ('accepted', 'running')`,
    [imports.rows.map(({ work_id: workId }) => workId), now],
  );
  await client.query(
    `UPDATE work_items SET status = 'failed', lease_token = NULL, completed_at = $2, outcome = '{"status":"discarded","reason":"project_archived"}'::jsonb
     WHERE project_id = $1 AND status IN ('accepted', 'blocked', 'running')`,
    [projectId, now],
  );
  await client.query(`UPDATE tutor_turns SET status = 'failed', completed_at = $2 WHERE project_id = $1 AND status IN ('accepted', 'running')`, [projectId, now]);
  await client.query(
    `UPDATE exercise_clarifications SET status = 'failed', failure_reason = 'project_archived' WHERE project_id = $1 AND status IN ('pending', 'running')`,
    [projectId],
  );
  await client.query(
    `UPDATE exercise_contestation_replies r SET status = 'failed', message = NULL FROM evidence_contestations c
     WHERE r.contestation_id = c.event_id AND c.project_id = $1 AND r.status IN ('pending', 'running', 'held')`, [projectId],
  );
  for (const { work_id: workId } of imports.rows) await client.query("SELECT pg_notify('repository_import_cancelled', $1)", [workId]);
  await closeContentCopiesOfArchivedProject(client, projectId);
}

/**
 * Startup defense in depth (web and worker): whatever is still open on an archived project, from any origin, is closed as the archive
 * closes it, before any recovery resumes it; a recovery never meets a write the archived project refuses, and never calls a provider.
 */
export async function closeOpenWorkOfArchivedProjects(pool: Pool, now: Date): Promise<void> {
  const projects = await pool.query<{ id: string }>(
    `SELECT p.id FROM projects p
     WHERE (SELECT l.transition FROM object_lifecycle_events l WHERE l.project_id = p.id AND l.object_type = 'project' AND l.object_id = p.id::text
            ORDER BY l.transition_order DESC LIMIT 1) = 'archived'
       AND (EXISTS (SELECT 1 FROM work_items w WHERE w.project_id = p.id AND w.status IN ('accepted', 'blocked', 'running'))
         OR EXISTS (SELECT 1 FROM tutor_turns t WHERE t.project_id = p.id AND t.status IN ('accepted', 'running'))
         OR EXISTS (SELECT 1 FROM exercise_clarifications c WHERE c.project_id = p.id AND c.status IN ('pending', 'running'))
          OR EXISTS (SELECT 1 FROM exercise_contestation_replies r JOIN evidence_contestations c ON c.event_id = r.contestation_id
                     WHERE c.project_id = p.id AND r.status IN ('pending', 'running', 'held'))
         OR EXISTS (SELECT 1 FROM repository_imports i WHERE i.project_id = p.id AND i.status IN ('accepted', 'running'))
         OR EXISTS (SELECT 1 FROM content_telemetry_copies k WHERE k.project_id = p.id AND k.sent_at IS NULL AND k.record IS NOT NULL))`,
  );
  for (const { id } of projects.rows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [id]);
      if (await isProjectArchived(client, id)) await invalidateWorkOfArchivedProject(client, id, now);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

/** The caller MUST hold a transaction; advisory locking serializes transitions on this object. */
export async function recordObjectLifecycleTransition(
  client: PoolClient,
  input: {
    readonly projectId: string;
    readonly objectType: LifecycleObjectType;
    readonly objectId: string;
    readonly transition: LifecycleTransition;
    readonly commandId: string;
    readonly occurredAt: Date;
  },
): Promise<{ readonly record: ObjectLifecycleRecord | null; readonly changed: boolean }> {
  const lockKey = JSON.stringify([input.projectId, input.objectType, input.objectId]);
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);
  const current = await readObjectLifecycleEvent(client, input);
  const isArchived = current?.transition === 'archived';
  const alreadyAtRequestedState = input.transition === 'archived' ? isArchived : !isArchived;
  if (alreadyAtRequestedState) return { record: current, changed: false };

  const inserted = await client.query<ObjectLifecycleRow>(
    `INSERT INTO object_lifecycle_events
       (project_id, object_type, object_id, transition, command_id, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (project_id, object_type, object_id, command_id, transition) DO NOTHING
     RETURNING id, project_id, object_type, object_id, transition, command_id, occurred_at`,
    [input.projectId, input.objectType, input.objectId, input.transition, input.commandId, input.occurredAt],
  );
  const row = inserted.rows[0];
  if (row) return { record: fromRow(row), changed: true };

  const replay = await client.query<ObjectLifecycleRow>(
    `SELECT id, project_id, object_type, object_id, transition, command_id, occurred_at
     FROM object_lifecycle_events
     WHERE project_id = $1 AND object_type = $2 AND object_id = $3 AND command_id = $4 AND transition = $5`,
    [input.projectId, input.objectType, input.objectId, input.commandId, input.transition],
  );
  const replayedRow = replay.rows[0];
  if (!replayedRow) throw new Error('The lifecycle transition could not be read after insertion.');
  return { record: fromRow(replayedRow), changed: false };
}
