import { Value } from '@sinclair/typebox/value';
import { RequestRoadmapPatchSchema, type AcceptedReceipt } from '@mentat/contract';
import { canonicalJson, isProjectArchived } from '@mentat/db';
import { acceptRoadmapPatchRequest } from '../../../../../../src/lib/roadmap-patch-request';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, jsonResponse, projectArchivedResponse, readJson } from '../../../../../../src/lib/http';
import { enqueueWork, getRuntime } from '../../../../../../src/lib/runtime';
import { readProjectSnapshot } from '../../../../../../src/lib/projects';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(projectId)) return errorResponse('not_found', 'Project not found.', 404);
  const input: unknown = await readJson(request);
  if (!Value.Check(RequestRoadmapPatchSchema, input)) return errorResponse('invalid_request', 'Provide a valid patch request.', 400);
  const payload = { expectedRoadmapVersion: input.expectedRoadmapVersion, ...(input.expectedPatchVersion === undefined ? {} : { expectedPatchVersion: input.expectedPatchVersion }), request: input.request };
  const client = await state.database.pool.connect();
  let workId: string;
  let receipt: AcceptedReceipt;
  try {
    await client.query('BEGIN');
    const eligibility = await client.query('SELECT id FROM accounts WHERE id = $1 AND deactivated_at IS NULL AND NOT password_change_required FOR SHARE', [session.accountId]);
    if (!eligibility.rowCount) { await client.query('ROLLBACK'); return errorResponse('account_unavailable', 'This account cannot request work.', 403); }
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([session.accountId, input.commandId])]);
    const project = await client.query('SELECT id FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [projectId, session.accountId]);
    if (!project.rowCount) { await client.query('ROLLBACK'); return errorResponse('not_found', 'Project not found.', 404); }
    if (await isProjectArchived(client, projectId)) { await client.query('ROLLBACK'); return projectArchivedResponse(projectId); }
    const prior = await client.query<{ command_type: string; project_id: string; payload: unknown; receipt: AcceptedReceipt; work_id: string }>('SELECT command_type, project_id, payload, receipt, work_id FROM commands WHERE account_id = $1 AND command_id = $2', [session.accountId, input.commandId]);
    if (prior.rows[0]) {
      const saved = prior.rows[0];
      await client.query('ROLLBACK');
      if (saved.command_type !== 'request_roadmap_patch' || saved.project_id !== projectId || canonicalJson(saved.payload) !== canonicalJson(payload)) return errorResponse('command_id_reused', 'This commandId was already used.', 409);
      receipt = saved.receipt;
      workId = saved.work_id;
    } else {
      const snapshot = await readProjectSnapshot(client, session.accountId, projectId);
      if (!snapshot) { await client.query('ROLLBACK'); return errorResponse('not_found', 'Project not found.', 404); }
      const roadmap = snapshot.roadmap;
      if ((roadmap?.version ?? 0) !== input.expectedRoadmapVersion) { await client.query('ROLLBACK'); return jsonResponse({ error: 'stale', message: 'Reload the current roadmap.', currentVersion: roadmap?.version ?? 0, snapshotUrl: `/api/projects/${projectId}` }, 409); }
      if (!roadmap || roadmap.status !== 'approved' || !roadmap.proposal || !snapshot.performances) { await client.query('ROLLBACK'); return jsonResponse({ error: 'conflict', message: 'An approved roadmap is required.', conflictType: 'roadmap_unavailable', factId: projectId }, 409); }
      const previous = snapshot.roadmapPatch;
      if ((previous?.version ?? 0) !== (input.expectedPatchVersion ?? 0)) { await client.query('ROLLBACK'); return jsonResponse({ error: 'stale', message: 'Reload the current patch.', currentVersion: previous?.version ?? 0, snapshotUrl: `/api/projects/${projectId}` }, 409); }
      const accepted = await acceptRoadmapPatchRequest(client, { accountId: session.accountId, projectId, commandId: input.commandId, commandType: 'request_roadmap_patch', payload, now: state.clock.now(), snapshot, request: input.request });
      workId = accepted.workId;
      receipt = accepted.receipt;
      await client.query('COMMIT');
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Roadmap patch request failed:', error);
    return errorResponse('command_not_accepted', 'The patch could not be requested.', 503);
  } finally { client.release(); }
  try { await enqueueWork(state, workId); } catch { return errorResponse('queue_unavailable', 'Retry this command with the same commandId.', 503); }
  return jsonResponse(receipt, 202);
}
