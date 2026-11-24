import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { ProposePerformancesRequestSchema, type AcceptedReceipt } from '@mentat/contract';
import { appendProjectEvent, canonicalJson, isProjectArchived } from '@mentat/db';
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
  if (!Value.Check(ProposePerformancesRequestSchema, input)) return errorResponse('invalid_request', 'Provide a valid diagnostic context.', 400);
  const payload = { diagnostic: input.diagnostic };
  const client = await state.database.pool.connect();
  let workId: string = randomUUID();
  let receipt: AcceptedReceipt;
  try {
    await client.query('BEGIN');
    const eligibility = await client.query<{ deactivated_at: Date | null; password_change_required: boolean }>('SELECT deactivated_at, password_change_required FROM accounts WHERE id = $1 FOR SHARE', [session.accountId]);
    if (!eligibility.rows[0] || eligibility.rows[0].deactivated_at || eligibility.rows[0].password_change_required) { await client.query('ROLLBACK'); return errorResponse('account_unavailable', 'This account cannot request work.', 403); }
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([session.accountId, input.commandId])]);
    const project = await client.query('SELECT id FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [projectId, session.accountId]);
    if (!project.rowCount) { await client.query('ROLLBACK'); return errorResponse('not_found', 'Project not found.', 404); }
    if (await isProjectArchived(client, projectId)) { await client.query('ROLLBACK'); return projectArchivedResponse(projectId); }
    const previous = await client.query<{ command_type: string; project_id: string; payload: unknown; receipt: AcceptedReceipt; work_id: string }>('SELECT command_type, project_id, payload, receipt, work_id FROM commands WHERE account_id = $1 AND command_id = $2', [session.accountId, input.commandId]);
    if (previous.rows[0]) {
      const saved = previous.rows[0];
      await client.query('ROLLBACK');
      if (saved.command_type !== 'propose_performances' || saved.project_id !== projectId || canonicalJson(saved.payload) !== canonicalJson(payload)) return errorResponse('command_id_reused', 'This commandId was already used.', 409);
      receipt = saved.receipt;
      workId = saved.work_id;
    } else {
      const snapshot = await readProjectSnapshot(client, session.accountId, projectId);
      if (!snapshot) { await client.query('ROLLBACK'); return errorResponse('not_found', 'Project not found.', 404); }
      if (snapshot.status !== 'ready' || !snapshot.goal || (snapshot.repositoryImport && !snapshot.repositorySource)) {
        await client.query('ROLLBACK');
        return jsonResponse({ error: 'conflict', message: 'Project is not ready for a proposal.', conflictType: 'project_not_ready', factId: projectId }, 409);
      }
      const active = await client.query<{ work_id: string }>('SELECT work_id FROM performance_proposal_runs WHERE project_id = $1 AND completed_at IS NULL', [projectId]);
      if (active.rows[0]) {
        await client.query('ROLLBACK');
        return jsonResponse({ error: 'conflict', message: 'A proposal is already in progress.', conflictType: 'proposal_in_progress', factId: active.rows[0].work_id }, 409);
      }
      const now = state.clock.now();
      await client.query(`INSERT INTO project_performance_selections (project_id, version, confirmed, proposal_status) VALUES ($1, 0, '[]'::jsonb, 'pending') ON CONFLICT (project_id) DO UPDATE SET proposal_status = 'pending'`, [projectId]);
      const next = await readProjectSnapshot(client, session.accountId, projectId);
      if (!next) throw new Error('Project vanished.');
      const event = await appendProjectEvent(client, { projectId, type: 'performance_proposal_accepted', now, causedBy: input.commandId, refs: { projectId, workId }, data: { ...next, asOfSeq: next.asOfSeq + 1 } });
      receipt = { status: 'accepted', commandId: input.commandId, workId, projectId, refs: { projectId, workId }, seq: event.seq, acceptedAt: now.toISOString() };
      await client.query(`INSERT INTO commands (account_id, command_id, command_type, payload, project_id, work_id, seq, receipt, accepted_at) VALUES ($1, $2, 'propose_performances', $3::jsonb, $4, $5, $6, $7::jsonb, $8)`, [session.accountId, input.commandId, JSON.stringify(payload), projectId, workId, event.seq, JSON.stringify(receipt), now]);
      await client.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at) VALUES ($1, $2, $3, $4, 'propose_performances', 'accepted', $5, $6)`, [workId, session.accountId, input.commandId, projectId, event.seq, now]);
      await client.query(`INSERT INTO performance_proposal_runs (work_id, project_id, diagnostic, context, context_version, selection_version) VALUES ($1, $2, $3::jsonb, $4::jsonb, 'initial-goal-v1', $5)`, [workId, projectId, JSON.stringify(input.diagnostic), JSON.stringify({ topic: snapshot.topic, goal: snapshot.goal, repository: snapshot.repositorySource }), snapshot.performances?.version ?? 0]);
      await client.query('COMMIT');
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Performance proposal command failed:', error);
    return errorResponse('command_not_accepted', 'The proposal could not be requested.', 503);
  } finally { client.release(); }
  try { await enqueueWork(state, workId); } catch { return errorResponse('queue_unavailable', 'Retry this command with the same commandId.', 503); }
  return jsonResponse(receipt, 202);
}
