import type { ProjectSnapshot, ProjectSummary } from '@mentat/contract';
import { readProjectSessionFocus, type DatabaseConnection } from '@mentat/db';

interface ProjectSnapshotRow {
  id: string;
  topic: string;
  goal: ProjectSnapshot['goal'];
  status: ProjectSnapshot['status'];
  created_at: Date;
  updated_at: Date;
  as_of_seq: number;
  archived_at: Date | null;
}

interface ProjectSummaryRow {
  id: string;
  topic: string;
  status: ProjectSummary['status'];
  as_of_seq: number;
  archived_at: Date | null;
}

export async function listProjectSummaries(
  database: DatabaseConnection,
  accountId: string,
  includeArchived = false,
): Promise<ProjectSummary[]> {
  const result = await database.pool.query<ProjectSummaryRow>(
    `SELECT p.id, p.topic, p.status,
            COALESCE((SELECT max(e.seq) FROM project_events e WHERE e.project_id = p.id), 0)::int AS as_of_seq,
            CASE WHEN lifecycle.transition = 'archived' THEN lifecycle.occurred_at ELSE NULL END AS archived_at
     FROM projects p
     LEFT JOIN LATERAL (
       SELECT transition, occurred_at
       FROM object_lifecycle_events
       WHERE project_id = p.id AND object_type = 'project' AND object_id = p.id::text
       ORDER BY transition_order DESC LIMIT 1
     ) lifecycle ON true
     WHERE p.account_id = $1 AND ($2::boolean OR lifecycle.transition IS DISTINCT FROM 'archived')
     ORDER BY p.created_at DESC`,
    [accountId, includeArchived],
  );
  return result.rows.map((row) => ({
    projectId: row.id,
    topic: row.topic,
    status: row.status,
    asOfSeq: row.as_of_seq,
    ...(row.archived_at ? { archivedAt: row.archived_at.toISOString() } : {}),
  }));
}

export async function readProjectSnapshot(
  database: DatabaseConnection,
  accountId: string,
  projectId: string,
  includeArchived = false,
): Promise<ProjectSnapshot | null> {
  const client = await database.pool.connect();
  try {
    await client.query('ROLLBACK');
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result = await client.query<ProjectSnapshotRow>(
      `SELECT p.id, p.topic, p.goal, p.status, p.created_at, p.updated_at,
              COALESCE((SELECT max(e.seq) FROM project_events e WHERE e.project_id = p.id), 0)::int AS as_of_seq,
              CASE WHEN lifecycle.transition = 'archived' THEN lifecycle.occurred_at ELSE NULL END AS archived_at
       FROM projects p
       LEFT JOIN LATERAL (
         SELECT transition, occurred_at
         FROM object_lifecycle_events
         WHERE project_id = p.id AND object_type = 'project' AND object_id = p.id::text
         ORDER BY transition_order DESC LIMIT 1
       ) lifecycle ON true
       WHERE p.id = $1 AND p.account_id = $2 AND ($3::boolean OR lifecycle.transition IS DISTINCT FROM 'archived')`,
      [projectId, accountId, includeArchived],
    );
    const project = result.rows[0];
    if (!project) {
      await client.query('ROLLBACK');
      return null;
    }
    const focus = await readProjectSessionFocus(client, projectId);
    await client.query('COMMIT');
    return {
      projectId: project.id,
      topic: project.topic,
      goal: project.goal,
      status: project.status,
      focus: focus as ProjectSnapshot['focus'],
      asOfSeq: project.as_of_seq,
      createdAt: project.created_at.toISOString(),
      updatedAt: project.updated_at.toISOString(),
      ...(project.archived_at ? { archivedAt: project.archived_at.toISOString() } : {}),
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
