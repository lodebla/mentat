import { Value } from '@sinclair/typebox/value';
import { ArchiveProjectRequestSchema, type CompletedReceipt } from '@mentat/contract';
import { appendProjectEvent, canonicalJson, isProjectArchived } from '@mentat/db';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, jsonResponse, projectArchivedResponse, readJson } from '../../../../../../src/lib/http';
import { readProjectSnapshot } from '../../../../../../src/lib/projects';
import { getRuntime } from '../../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(projectId)) return errorResponse('not_found', 'Project not found.', 404);
  const input: unknown = await readJson(request);
  if (!Value.Check(ArchiveProjectRequestSchema, input)) return errorResponse('invalid_request', 'Provide a commandId.', 400);
  const client = await runtimeState.database.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([session.accountId, input.commandId])]);
    const account = await client.query('SELECT 1 FROM accounts WHERE id = $1 AND deactivated_at IS NULL FOR SHARE', [session.accountId]);
    if (!account.rowCount) { await client.query('ROLLBACK'); return errorResponse('account_deactivated', 'This account is disabled.', 403); }
    const previous = await client.query<{ command_type: string; project_id: string; payload: unknown; receipt: CompletedReceipt }>(
      'SELECT command_type, project_id, payload, receipt FROM commands WHERE account_id = $1 AND command_id = $2', [session.accountId, input.commandId]);
    const prior = previous.rows[0];
    if (prior) {
      await client.query('ROLLBACK');
      if (prior.command_type !== 'cancel_repository_import' || prior.project_id !== projectId || canonicalJson(prior.payload) !== canonicalJson({})) return errorResponse('command_id_reused', 'This commandId was already used.', 409);
      return jsonResponse(prior.receipt);
    }
    // The project first, then its work, as «Archivia» does: the two never wait on each other in opposite order.
    const project = await client.query('SELECT 1 FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [projectId, session.accountId]);
    const active = await client.query<{ id: string; work_id: string }>(
      `SELECT i.id, i.work_id FROM repository_imports i JOIN work_items w ON w.id = i.work_id
       WHERE i.project_id = $1 AND i.account_id = $2 AND i.status IN ('accepted', 'running') AND w.status IN ('accepted', 'running') FOR UPDATE OF w`, [projectId, session.accountId]);
    if (!project.rowCount) { await client.query('ROLLBACK'); return errorResponse('not_found', 'Project not found.', 404); }
    if (await isProjectArchived(client, projectId)) { await client.query('ROLLBACK'); return projectArchivedResponse(projectId); }
    const importing = active.rows[0];
    if (!importing) { await client.query('ROLLBACK'); return jsonResponse({ error: 'conflict', message: 'No repository import is running.', conflictType: 'repository_import_not_running', factId: projectId }, 409); }
    const now = runtimeState.clock.now();
    await client.query("UPDATE work_items SET status = 'completed', lease_token = NULL, completed_at = $2, outcome = $3::jsonb WHERE id = $1", [importing.work_id, now, JSON.stringify({ status: 'cancelled' })]);
    await client.query("UPDATE repository_imports SET status = 'cancelled', message = 'Annullata dal learner', completed_at = $2, updated_at = $2 WHERE id = $1", [importing.id, now]);
    await client.query('UPDATE projects SET updated_at = $2 WHERE id = $1', [projectId, now]);
    const snapshot = await readProjectSnapshot(client, session.accountId, projectId);
    if (!snapshot) throw new Error('Project unavailable');
    const seq = snapshot.asOfSeq + 1;
    await appendProjectEvent(client, { projectId, type: 'repository_import_cancelled', now, causedBy: input.commandId, refs: { projectId, repositoryImportId: importing.id, workId: importing.work_id }, data: { ...snapshot, asOfSeq: seq } });
    const receipt: CompletedReceipt = { status: 'completed', commandId: input.commandId, projectId, refs: { projectId, repositoryImportId: importing.id }, seq, completedAt: now.toISOString() };
    await client.query(`INSERT INTO commands (account_id, command_id, command_type, payload, project_id, work_id, seq, receipt, accepted_at)
      VALUES ($1, $2, 'cancel_repository_import', '{}'::jsonb, $3, NULL, $4, $5::jsonb, $6)`, [session.accountId, input.commandId, projectId, seq, JSON.stringify(receipt), now]);
    await client.query("SELECT pg_notify('repository_import_cancelled', $1)", [importing.work_id]);
    await client.query('COMMIT');
    return jsonResponse(receipt);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Repository cancellation failed:', error);
    return errorResponse('command_not_accepted', 'The import could not be cancelled.', 503);
  } finally { client.release(); }
}
