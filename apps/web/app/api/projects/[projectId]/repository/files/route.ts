import type { Buffer } from 'node:buffer';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../../src/lib/http';
import { getRuntime } from '../../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface FileRow {
  readonly path: string;
  readonly kind: 'file' | 'alias';
  readonly content: Buffer;
  readonly alias_target_path: string | null;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);

  const { projectId } = await context.params;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(projectId)) {
    return errorResponse('not_found', 'Project not found.', 404);
  }
  const parameters = new URL(request.url).searchParams;
  const requestedPaths = parameters.getAll('path');
  if (requestedPaths.length !== 1 || requestedPaths[0] === '') {
    return errorResponse('invalid_request', 'Provide a single repository file path.', 400);
  }
  const result = await runtimeState.database.pool.query<FileRow>(
    `SELECT file.path, file.kind, content.content, file.alias_target_path
     FROM repository_sources source
     JOIN repository_snapshot_files file ON file.snapshot_id = source.current_snapshot_id
       AND file.account_id = source.account_id
     JOIN repository_contents content ON content.account_id = file.account_id
       AND content.digest = file.digest
     LEFT JOIN LATERAL (
       SELECT transition FROM object_lifecycle_events
       WHERE project_id = source.project_id AND object_type = 'project' AND object_id = source.project_id::text
       ORDER BY transition_order DESC LIMIT 1
     ) lifecycle ON true
     WHERE source.project_id = $1 AND source.account_id = $2 AND file.path = $3
       AND lifecycle.transition IS DISTINCT FROM 'archived'`,
    [projectId, session.accountId, requestedPaths[0]],
  );
  const file = result.rows[0];
  if (!file) return errorResponse('not_found', 'Repository file not found.', 404);
  return jsonResponse({
    path: file.path,
    kind: file.kind,
    content: file.content.toString('utf8'),
    ...(file.alias_target_path === null ? {} : { targetPath: file.alias_target_path }),
  });
}
