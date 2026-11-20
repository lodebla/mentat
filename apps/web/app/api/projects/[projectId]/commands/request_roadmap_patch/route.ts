import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { RequestRoadmapPatchSchema, type AcceptedReceipt } from '@mentat/contract';
import { appendProjectEvent, canonicalJson } from '@mentat/db';
import { readLimits } from '../../../../../../../../packages/instance/src/limits';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../../../src/lib/http';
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
  let workId: string = randomUUID();
  let receipt: AcceptedReceipt;
  try {
    await client.query('BEGIN');
    const eligibility = await client.query('SELECT id FROM accounts WHERE id = $1 AND deactivated_at IS NULL AND NOT password_change_required FOR SHARE', [session.accountId]);
    if (!eligibility.rowCount) { await client.query('ROLLBACK'); return errorResponse('account_unavailable', 'This account cannot request work.', 403); }
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([session.accountId, input.commandId])]);
    const project = await client.query('SELECT id FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [projectId, session.accountId]);
    if (!project.rowCount) { await client.query('ROLLBACK'); return errorResponse('not_found', 'Project not found.', 404); }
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
      const now = state.clock.now();
      const version = (previous?.version ?? 0) + 1;
      const view = { workId, version, baseVersion: roadmap.version, previousWorkId: previous?.workId ?? null, request: input.request, status: 'pending' as const, operations: [], effects: [], preview: null, issues: [], failure: null, createdAt: now.toISOString(), completedAt: null, appliedAt: null, appliedRoadmapVersion: null };
      const event = await appendProjectEvent(client, { projectId, type: 'roadmap_patch_requested', now, causedBy: input.commandId, refs: { projectId, workId }, data: { ...snapshot, roadmapPatch: view, asOfSeq: snapshot.asOfSeq + 1 } });
      receipt = { status: 'accepted', commandId: input.commandId, workId, projectId, refs: { projectId, workId }, seq: event.seq, acceptedAt: now.toISOString() };
      await client.query(`INSERT INTO commands (account_id, command_id, command_type, payload, project_id, work_id, seq, receipt, accepted_at) VALUES ($1, $2, 'request_roadmap_patch', $3::jsonb, $4, $5, $6, $7::jsonb, $8)`, [session.accountId, input.commandId, JSON.stringify(payload), projectId, workId, event.seq, JSON.stringify(receipt), now]);
      await client.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at) VALUES ($1, $2, $3, $4, 'generate_roadmap', 'accepted', $5, $6)`, [workId, session.accountId, input.commandId, projectId, event.seq, now]);
      await client.query(`INSERT INTO roadmap_generation_runs (work_id, project_id, context, performance_version, roadmap_version, max_restarts, cycle_id) VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7)`, [workId, projectId, JSON.stringify({ kind: 'patch', roadmap: roadmap.proposal, performances: snapshot.performances.confirmed, request: input.request, previousPatch: previous ?? null, createdAt: now.toISOString() }), snapshot.performances.version, roadmap.version, Math.min(1, Math.max(0, readLimits().roadmapRestarts)), randomUUID()]);
      await client.query(`INSERT INTO roadmap_patch_proposals (work_id, project_id, version, base_version, previous_work_id, request, status, created_at) VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7)`, [workId, projectId, version, roadmap.version, previous?.workId ?? null, input.request, now]);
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
