import type { ProjectSnapshot, ProjectSummary } from '@mentat/contract';
import type { DatabaseConnection } from '@mentat/db';

interface ProjectSnapshotRow {
  id: string;
  topic: string;
  goal: ProjectSnapshot['goal'];
  status: ProjectSnapshot['status'];
  created_at: Date;
  updated_at: Date;
  as_of_seq: number;
}

interface ProjectSummaryRow {
  id: string;
  topic: string;
  status: ProjectSummary['status'];
  as_of_seq: number;
}

export async function listProjectSummaries(
  database: DatabaseConnection,
  accountId: string,
): Promise<ProjectSummary[]> {
  const result = await database.pool.query<ProjectSummaryRow>(
    `SELECT p.id, p.topic, p.status,
            COALESCE((SELECT max(e.seq) FROM project_events e WHERE e.project_id = p.id), 0)::int AS as_of_seq
     FROM projects p WHERE p.account_id = $1 ORDER BY p.created_at DESC`,
    [accountId],
  );
  return result.rows.map((row) => ({
    projectId: row.id,
    topic: row.topic,
    status: row.status,
    asOfSeq: row.as_of_seq,
  }));
}

export async function readProjectSnapshot(
  database: DatabaseConnection,
  accountId: string,
  projectId: string,
): Promise<ProjectSnapshot | null> {
  const result = await database.pool.query<ProjectSnapshotRow>(
    `SELECT p.id, p.topic, p.goal, p.status, p.created_at, p.updated_at,
            COALESCE((SELECT max(e.seq) FROM project_events e WHERE e.project_id = p.id), 0)::int AS as_of_seq
     FROM projects p WHERE p.id = $1 AND p.account_id = $2`,
    [projectId, accountId],
  );
  const project = result.rows[0];
  return project
    ? {
        projectId: project.id,
        topic: project.topic,
        goal: project.goal,
        status: project.status,
        asOfSeq: project.as_of_seq,
        createdAt: project.created_at.toISOString(),
        updatedAt: project.updated_at.toISOString(),
      }
    : null;
}
