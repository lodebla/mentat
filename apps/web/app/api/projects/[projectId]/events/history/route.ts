import { authenticatedSession } from '../../../../../../src/lib/auth';
import { projectEventFromRow, type ProjectEventRow } from '../../../../../../src/lib/project-events';
import { errorResponse, jsonResponse } from '../../../../../../src/lib/http';
import { getRuntime } from '../../../../../../src/lib/runtime';
import { readProjectSnapshot } from '../../../../../../src/lib/projects';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const defaultPageSize = 50;
const maximumPageSize = 100;

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);

  const { projectId } = await context.params;
  const url = new URL(request.url);
  const beforeText = url.searchParams.get('before');
  const before = beforeText === null ? null : Number(beforeText);
  if (before !== null && (!Number.isSafeInteger(before) || before < 1)) {
    return errorResponse('invalid_cursor', 'The history cursor must be a positive sequence.', 400);
  }
  const limitText = url.searchParams.get('limit');
  const limit = limitText === null ? defaultPageSize : Number(limitText);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximumPageSize) {
    return errorResponse('invalid_page_size', 'The history page size must be between 1 and 100.', 400);
  }

  const result = await runtimeState.database.pool.query<ProjectEventRow>(
    `SELECT e.seq, e.event_id, e.project_id, e.schema_version, e.session_id, e.event_type,
            e.occurred_at, e.recorded_at, e.caused_by, e.refs, e.data AS data
     FROM project_events e JOIN projects p ON p.id = e.project_id
     WHERE e.project_id = $1 AND p.account_id = $2 AND ($3::int IS NULL OR e.seq < $3)
     ORDER BY e.seq DESC LIMIT $4`,
    [projectId, session.accountId, before, limit + 1],
  );
  if (result.rowCount === 0) {
    const project = await runtimeState.database.pool.query(
      'SELECT 1 FROM projects WHERE id = $1 AND account_id = $2',
      [projectId, session.accountId],
    );
    if (project.rowCount === 0) return errorResponse('not_found', 'Project not found.', 404);
  }

  const hasOlderPage = result.rows.length > limit;
  const snapshot = result.rows.some((row) => row.event_type.startsWith('project_'))
    ? await readProjectSnapshot(runtimeState.database, session.accountId, projectId)
    : null;
  const pageRows = result.rows.slice(0, limit);
  const events = pageRows.reverse().map((row) => projectEventFromRow(
    snapshot && row.event_type.startsWith('project_') ? { ...row, data: snapshot } : row,
  ));
  if (events.some((event) => event === null)) {
    return errorResponse('event_contract_invalid', 'The event history uses an incompatible contract.', 503);
  }

  return jsonResponse({
    projectId,
    events,
    nextBefore: hasOlderPage ? pageRows[pageRows.length - 1]?.seq ?? null : null,
  });
}
