import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { PrepareExerciseRequestSchema, type AcceptedReceipt } from '@mentat/contract';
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
  if (!Value.Check(PrepareExerciseRequestSchema, input)) return errorResponse('invalid_request', 'Provide a target and level.', 400);
  const payload = { targetId: input.targetId, level: input.level };
  const client = await state.database.pool.connect();
  let workId: string = randomUUID();
  let receipt: AcceptedReceipt;
  try {
    await client.query('BEGIN');
    const eligible = await client.query('SELECT id FROM accounts WHERE id = $1 AND deactivated_at IS NULL AND NOT password_change_required FOR SHARE', [session.accountId]);
    if (!eligible.rowCount) { await client.query('ROLLBACK'); return errorResponse('account_unavailable', 'This account cannot request work.', 403); }
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([session.accountId, input.commandId])]);
    const project = await client.query('SELECT id FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [projectId, session.accountId]);
    if (!project.rowCount) { await client.query('ROLLBACK'); return errorResponse('not_found', 'Project not found.', 404); }
    if (await isProjectArchived(client, projectId)) { await client.query('ROLLBACK'); return projectArchivedResponse(projectId); }
    const previous = await client.query<{ command_type: string; project_id: string; payload: unknown; receipt: AcceptedReceipt; work_id: string }>('SELECT command_type, project_id, payload, receipt, work_id FROM commands WHERE account_id = $1 AND command_id = $2', [session.accountId, input.commandId]);
    if (previous.rows[0]) {
      const saved = previous.rows[0];
      await client.query('ROLLBACK');
      if (saved.command_type !== 'prepare_exercise' || saved.project_id !== projectId || canonicalJson(saved.payload) !== canonicalJson(payload)) return errorResponse('command_id_reused', 'This commandId was already used.', 409);
      receipt = saved.receipt; workId = saved.work_id;
    } else {
      const snapshot = await readProjectSnapshot(client, session.accountId, projectId);
      if (!snapshot) { await client.query('ROLLBACK'); return errorResponse('not_found', 'Project not found.', 404); }
      const target = snapshot.roadmap?.status === 'approved' ? snapshot.roadmap.proposal?.targets.find(({ id }) => id === input.targetId) : undefined;
      if (!target || snapshot.status !== 'ready') { await client.query('ROLLBACK'); return jsonResponse({ error: 'conflict', message: 'An approved roadmap target is required.', conflictType: 'target_unavailable', factId: projectId }, 409); }
      const now = state.clock.now();
      await client.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at) VALUES ($1, $2, $3, $4, 'prepare_exercise', 'accepted', $5, $6)`, [workId, session.accountId, input.commandId, projectId, snapshot.asOfSeq + 1, now]);
      await client.query(`INSERT INTO exercise_preparations (work_id, project_id, target_id, target_revision, target_statement, level, roadmap_version, status) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')`, [workId, projectId, target.id, target.revision, target.statement, input.level, snapshot.roadmap!.version]);
      const next = await readProjectSnapshot(client, session.accountId, projectId);
      if (!next) throw new Error('Project unavailable');
      const event = await appendProjectEvent(client, { projectId, type: 'exercise_preparation_accepted', now, causedBy: input.commandId, refs: { projectId, workId }, data: { ...next, asOfSeq: next.asOfSeq + 1 } });
      receipt = { status: 'accepted', commandId: input.commandId, workId, projectId, refs: { projectId, workId }, seq: event.seq, acceptedAt: now.toISOString() };
      await client.query(`INSERT INTO commands (account_id, command_id, command_type, payload, project_id, work_id, seq, receipt, accepted_at) VALUES ($1, $2, 'prepare_exercise', $3::jsonb, $4, $5, $6, $7::jsonb, $8)`, [session.accountId, input.commandId, JSON.stringify(payload), projectId, workId, event.seq, JSON.stringify(receipt), now]);
      await client.query('COMMIT');
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Exercise preparation command failed:', error);
    return errorResponse('command_not_accepted', 'The exercise could not be requested.', 503);
  } finally { client.release(); }
  try { await enqueueWork(state, workId); } catch { return errorResponse('queue_unavailable', 'Retry this command with the same commandId.', 503); }
  return jsonResponse(receipt, 202);
}
