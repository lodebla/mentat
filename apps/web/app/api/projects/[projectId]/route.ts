import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface ProjectRow {
  id: string;
  name: string;
  status: 'creating' | 'ready' | 'failed';
  created_at: Date;
  updated_at: Date;
  as_of_seq: number;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) {
    return errorResponse('unauthorized', 'Sign in to continue.', 401);
  }

  const { projectId } = await context.params;
  const result = await runtimeState.database.pool.query<ProjectRow>(
    `SELECT p.id, p.name, p.status, p.created_at, p.updated_at,
            COALESCE((SELECT max(e.seq) FROM project_events e WHERE e.project_id = p.id), 0)::int AS as_of_seq
     FROM projects p WHERE p.id = $1 AND p.account_id = $2`,
    [projectId, session.accountId],
  );
  const project = result.rows[0];
  if (!project) {
    return errorResponse('not_found', 'Project not found.', 404);
  }

  return jsonResponse({
    projectId: project.id,
    name: project.name,
    status: project.status,
    asOfSeq: project.as_of_seq,
    createdAt: project.created_at.toISOString(),
    updatedAt: project.updated_at.toISOString(),
  });
}
