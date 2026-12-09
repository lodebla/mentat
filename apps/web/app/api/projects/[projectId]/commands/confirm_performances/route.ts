import { Value } from '@sinclair/typebox/value';
import { ConfirmPerformancesRequestSchema, type CompletedReceipt } from '@mentat/contract';
import { appendProjectEvent, canonicalJson, isProjectArchived } from '@mentat/db';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, jsonResponse, projectArchivedResponse, readJson } from '../../../../../../src/lib/http';
import { enqueueWork, getRuntime } from '../../../../../../src/lib/runtime';
import { acceptRoadmapPatchRequest } from '../../../../../../src/lib/roadmap-patch-request';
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
  if (!Value.Check(ConfirmPerformancesRequestSchema, input)) return errorResponse('invalid_request', 'Provide a valid selection and version.', 400);
  if (new Set(input.performances.map(({ id }) => id)).size !== input.performances.length) return errorResponse('invalid_request', 'Performance IDs must be unique.', 400);
  const payload = { expectedVersion: input.expectedVersion, performances: input.performances };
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
      if (saved.command_type !== 'confirm_performances' || saved.project_id !== projectId || canonicalJson(saved.payload) !== canonicalJson(payload)) return errorResponse('command_id_reused', 'This commandId was already used.', 409);
      return jsonResponse(saved.receipt);
    }
    const current = await client.query<{ version: number }>('SELECT version FROM project_performance_selections WHERE project_id = $1', [projectId]);
    const version = current.rows[0]?.version ?? 0;
    if (version !== input.expectedVersion) {
      await client.query('ROLLBACK');
      return jsonResponse({ error: 'stale', message: 'Reload the current selection.', currentVersion: version, snapshotUrl: `/api/projects/${projectId}` }, 409);
    }
    const snapshotBefore = await readProjectSnapshot(client, session.accountId, projectId);
    if (!snapshotBefore) { await client.query('ROLLBACK'); return errorResponse('not_found', 'Project not found.', 404); }
    const now = state.clock.now();
    if (snapshotBefore.status !== 'ready') {
      await client.query('ROLLBACK');
      return jsonResponse({ error: 'conflict', message: 'Project is not ready.', conflictType: 'project_not_ready', factId: projectId }, 409);
    }
    if (snapshotBefore.roadmap?.status === 'approved') {
      // An approved roadmap changes only through a confirmed patch: the new list becomes a patch proposal, nothing changes now.
      if (!snapshotBefore.roadmap.proposal || snapshotBefore.roadmapPatch?.status === 'pending') {
        await client.query('ROLLBACK');
        return jsonResponse({ error: 'conflict', message: 'Wait for the patch being prepared before changing performances.', conflictType: 'roadmap_patch_pending', factId: projectId }, 409);
      }
      const { receipt, workId } = await acceptRoadmapPatchRequest(client, {
        accountId: session.accountId, projectId, commandId: input.commandId, commandType: 'confirm_performances', payload, now, snapshot: snapshotBefore,
        request: performanceChangeRequest(snapshotBefore.performances?.confirmed ?? [], input.performances), performances: input.performances,
      });
      await client.query('COMMIT');
      try { await enqueueWork(state, workId); } catch { return errorResponse('queue_unavailable', 'Retry this command with the same commandId.', 503); }
      return jsonResponse(receipt, 202);
    }
    await client.query(`INSERT INTO project_performance_selections (project_id, version, confirmed) VALUES ($1, $2, $3::jsonb)
      ON CONFLICT (project_id) DO UPDATE SET version = EXCLUDED.version, confirmed = EXCLUDED.confirmed`, [projectId, version + 1, JSON.stringify(input.performances)]);
    const snapshot = await readProjectSnapshot(client, session.accountId, projectId);
    if (!snapshot) throw new Error('Project vanished during confirmation.');
    const event = await appendProjectEvent(client, { projectId, type: 'performances_confirmed', now, causedBy: input.commandId, refs: { projectId }, data: { ...snapshot, asOfSeq: snapshot.asOfSeq + 1 } });
    const receipt: CompletedReceipt = { status: 'completed', commandId: input.commandId, projectId, refs: { projectId }, seq: event.seq, completedAt: now.toISOString() };
    await client.query(`INSERT INTO commands (account_id, command_id, command_type, payload, project_id, work_id, seq, receipt, accepted_at) VALUES ($1, $2, 'confirm_performances', $3::jsonb, $4, NULL, $5, $6::jsonb, $7)`, [session.accountId, input.commandId, JSON.stringify(payload), projectId, event.seq, JSON.stringify(receipt), now]);
    await client.query('COMMIT');
    return jsonResponse(receipt);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Performance confirmation failed:', error);
    return errorResponse('command_not_accepted', 'The selection could not be confirmed.', 503);
  } finally { client.release(); }
}

/** The text of the roadmap change request, shown to the learner as its «Richiesta»: which approved competences are added, changed or removed (with their IDs). */
function performanceChangeRequest(before: readonly { id: string; statement: string }[], after: readonly { id: string; statement: string }[]): string {
  const lines = [
    ...after.filter(({ id }) => !before.some((entry) => entry.id === id)).map(({ id, statement }) => `Aggiungi la competenza ${id}: «${statement}». Collega i nodi necessari e aggiungi nodi e prerequisiti mancanti.`),
    ...after.filter(({ id, statement }) => before.some((entry) => entry.id === id && entry.statement !== statement)).map(({ id, statement }) => `Modifica la competenza ${id} in «${statement}» e aggiorna i nodi collegati.`),
    ...before.filter(({ id }) => !after.some((entry) => entry.id === id)).map(({ id, statement }) => `Togli la competenza ${id} («${statement}»). Mantieni i nodi utili ad altre competenze; proponi di archiviare quelli rimasti inutili.`),
  ];
  return (lines.length ? lines : ['Conferma le competenze approvate senza cambiamenti.']).join('\n');
}
