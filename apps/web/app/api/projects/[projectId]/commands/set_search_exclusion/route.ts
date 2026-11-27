import { Value } from '@sinclair/typebox/value';
import { ApplyRepositoryExclusionsRequestSchema, SetSearchExclusionRequestSchema, type CompletedReceipt } from '@mentat/contract';
import { appendProjectEvent, canonicalJson, isProjectArchived } from '@mentat/db';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, jsonResponse, projectArchivedResponse, readJson } from '../../../../../../src/lib/http';
import { getRuntime } from '../../../../../../src/lib/runtime';
import { readProjectSnapshot } from '../../../../../../src/lib/projects';
import { acceptRepositoryUpdate } from '../../../../../../src/lib/repository-update-command';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(projectId)) return errorResponse('not_found', 'Project not found.', 404);
  const input: unknown = await readJson(request);
  if (Value.Check(ApplyRepositoryExclusionsRequestSchema, input)) return acceptRepositoryUpdate(state, session, projectId, { type: 'set_search_exclusion', input });
  if (!Value.Check(SetSearchExclusionRequestSchema, input)) return errorResponse('invalid_request', 'Provide a valid preference.', 400);
  const payload = { excludeFromOtherProjectsSearch: input.excludeFromOtherProjectsSearch };
  const client = await state.database.pool.connect();
  try {
    await client.query('BEGIN');
    const eligibility = await client.query<{ deactivated_at: Date | null; password_change_required: boolean }>('SELECT deactivated_at, password_change_required FROM accounts WHERE id = $1 FOR SHARE', [session.accountId]);
    if (!eligibility.rows[0] || eligibility.rows[0].deactivated_at || eligibility.rows[0].password_change_required) {
      await client.query('ROLLBACK');
      return errorResponse('account_unavailable', 'This account cannot change the project.', 403);
    }
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([session.accountId, input.commandId])]);
    const project = await client.query('SELECT id FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [projectId, session.accountId]);
    if (!project.rowCount) { await client.query('ROLLBACK'); return errorResponse('not_found', 'Project not found.', 404); }
    if (await isProjectArchived(client, projectId)) { await client.query('ROLLBACK'); return projectArchivedResponse(projectId); }
    const prior = await client.query<{ command_type: string; project_id: string; payload: unknown; receipt: unknown }>('SELECT command_type, project_id, payload, receipt FROM commands WHERE account_id = $1 AND command_id = $2', [session.accountId, input.commandId]);
    if (prior.rows[0]) {
      await client.query('ROLLBACK');
      const saved = prior.rows[0];
      if (saved.command_type !== 'set_search_exclusion' || saved.project_id !== projectId || canonicalJson(saved.payload) !== canonicalJson(payload)) return errorResponse('command_id_reused', 'This commandId was already used.', 409);
      return jsonResponse(saved.receipt);
    }
    const before = await readProjectSnapshot(client, session.accountId, projectId);
    if (!before) { await client.query('ROLLBACK'); return errorResponse('not_found', 'Project not found.', 404); }
    await client.query('UPDATE projects SET exclude_from_other_projects_search = $1 WHERE id = $2', [input.excludeFromOtherProjectsSearch, projectId]);
    const snapshot = await readProjectSnapshot(client, session.accountId, projectId);
    if (!snapshot) throw new Error('Project vanished during preference update.');
    const now = state.clock.now();
    const event = await appendProjectEvent(client, { projectId, type: 'project_search_exclusion_changed', now, causedBy: input.commandId, refs: { projectId }, data: { ...snapshot, asOfSeq: snapshot.asOfSeq + 1 } });
    const receipt: CompletedReceipt = { status: 'completed', commandId: input.commandId, projectId, refs: { projectId }, seq: event.seq, completedAt: now.toISOString() };
    await client.query(`INSERT INTO commands (account_id, command_id, command_type, payload, project_id, work_id, seq, receipt, accepted_at) VALUES ($1, $2, 'set_search_exclusion', $3::jsonb, $4, NULL, $5, $6::jsonb, $7)`, [session.accountId, input.commandId, JSON.stringify(payload), projectId, event.seq, JSON.stringify(receipt), now]);
    await client.query('COMMIT');
    return jsonResponse(receipt);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Search exclusion failed:', error);
    return errorResponse('command_not_accepted', 'The preference could not be saved.', 503);
  } finally { client.release(); }
}
