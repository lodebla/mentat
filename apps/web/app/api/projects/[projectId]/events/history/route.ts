import { authenticatedSession } from '../../../../../../src/lib/auth';
import { isProjectSnapshotEventType, projectEventFromRow, type ProjectEventRow } from '../../../../../../src/lib/project-events';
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
  const includeArchivedText = url.searchParams.get('includeArchived');
  if (includeArchivedText !== null && includeArchivedText !== 'true' && includeArchivedText !== 'false') {
    return errorResponse('invalid_request', 'includeArchived must be true or false.', 400);
  }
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
  const accessibleProject = await runtimeState.database.pool.query(
    `SELECT 1 FROM projects p
     LEFT JOIN LATERAL (
       SELECT transition
       FROM object_lifecycle_events
       WHERE project_id = p.id AND object_type = 'project' AND object_id = p.id::text
       ORDER BY transition_order DESC LIMIT 1
     ) lifecycle ON true
     WHERE p.id = $1 AND p.account_id = $2
       AND ($3::boolean OR lifecycle.transition IS DISTINCT FROM 'archived')`,
    [projectId, session.accountId, includeArchivedText === 'true'],
  );
  if (accessibleProject.rowCount === 0) return errorResponse('not_found', 'Project not found.', 404);

  const result = await runtimeState.database.pool.query<ProjectEventRow>(
    `SELECT e.seq, e.event_id, e.project_id, e.schema_version, e.session_id, e.event_type,
            e.occurred_at, e.recorded_at, e.caused_by, e.refs, e.support_deleted,
            CASE WHEN e.event_type IN ('project_creation_accepted', 'project_created', 'project_archived', 'project_creation_failed') THEN jsonb_build_object(
              'projectId', p.id,
              'topic', p.topic,
              'goal', p.goal,
              'status', p.status,
              'asOfSeq', (SELECT COALESCE(max(current_event.seq), 0)::int
                          FROM project_events current_event WHERE current_event.project_id = p.id),
              'createdAt', p.created_at,
              'updatedAt', p.updated_at,
              'archivedAt', (
                SELECT CASE WHEN lifecycle.transition = 'archived' THEN lifecycle.occurred_at ELSE NULL END
                FROM object_lifecycle_events lifecycle
                WHERE lifecycle.project_id = p.id AND lifecycle.object_type = 'project' AND lifecycle.object_id = p.id::text
                ORDER BY lifecycle.transition_order DESC LIMIT 1
              )
            ) ELSE e.data END AS data
     FROM project_events e JOIN projects p ON p.id = e.project_id
     WHERE e.project_id = $1 AND p.account_id = $2 AND ($3::int IS NULL OR e.seq < $3)
     ORDER BY e.seq DESC LIMIT $4`,
    [projectId, session.accountId, before, limit + 1],
  );

  const hasOlderPage = result.rows.length > limit;
  const pageRows = result.rows.slice(0, limit);
  if (pageRows.some((row) => isProjectSnapshotEventType(row.event_type))) {
    const snapshot = await readProjectSnapshot(
      runtimeState.database,
      session.accountId,
      projectId,
      includeArchivedText === 'true',
    );
    if (!snapshot) return errorResponse('not_found', 'Project not found.', 404);
    for (const row of pageRows) {
      if (isProjectSnapshotEventType(row.event_type)) row.data = { ...snapshot };
    }
  }
  const events = pageRows.reverse().map(projectEventFromRow);
  if (events.some((event) => event === null)) {
    return errorResponse('event_contract_invalid', 'The event history uses an incompatible contract.', 503);
  }

  return jsonResponse({
    projectId,
    events,
    nextBefore: hasOlderPage ? pageRows[pageRows.length - 1]?.seq ?? null : null,
  });
}
