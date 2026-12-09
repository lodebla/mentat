import { Value } from '@sinclair/typebox/value';
import { ApproveRoadmapRequestSchema, type CompletedReceipt } from '@mentat/contract';
import { appendProjectEvent, canonicalJson, closePreparationSession, createRepositoryReader, isProjectArchived, offerPretestInTransaction } from '@mentat/db';
import { validateRoadmap } from '@mentat/engine';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, jsonResponse, projectArchivedResponse, readJson } from '../../../../../../src/lib/http';
import { getRuntime } from '../../../../../../src/lib/runtime';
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
  if (!Value.Check(ApproveRoadmapRequestSchema, input)) return errorResponse('invalid_request', 'Provide a valid proposal version.', 400);
  const payload = { expectedVersion: input.expectedVersion };
  const client = await state.database.pool.connect();
  try {
    await client.query('BEGIN');
    const eligibility = await client.query('SELECT id FROM accounts WHERE id = $1 AND deactivated_at IS NULL AND NOT password_change_required FOR SHARE', [session.accountId]);
    if (!eligibility.rowCount) { await client.query('ROLLBACK'); return errorResponse('account_unavailable', 'This account cannot change the project.', 403); }
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([session.accountId, input.commandId])]);
    const project = await client.query('SELECT id FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [projectId, session.accountId]);
    if (!project.rowCount) { await client.query('ROLLBACK'); return errorResponse('not_found', 'Project not found.', 404); }
    if (await isProjectArchived(client, projectId)) { await client.query('ROLLBACK'); return projectArchivedResponse(projectId); }
    const prior = await client.query<{ command_type: string; project_id: string; payload: unknown; receipt: unknown }>('SELECT command_type, project_id, payload, receipt FROM commands WHERE account_id = $1 AND command_id = $2', [session.accountId, input.commandId]);
    if (prior.rows[0]) {
      await client.query('ROLLBACK');
      const saved = prior.rows[0];
      if (saved.command_type !== 'approve_roadmap' || saved.project_id !== projectId || canonicalJson(saved.payload) !== canonicalJson(payload)) return errorResponse('command_id_reused', 'This commandId was already used.', 409);
      return jsonResponse(saved.receipt);
    }
    const snapshot = await readProjectSnapshot(client, session.accountId, projectId);
    if (!snapshot) { await client.query('ROLLBACK'); return errorResponse('not_found', 'Project not found.', 404); }
    const roadmap = snapshot.roadmap;
    if ((roadmap?.version ?? 0) !== input.expectedVersion) { await client.query('ROLLBACK'); return jsonResponse({ error: 'stale', message: 'Reload the current proposal.', currentVersion: roadmap?.version ?? 0, snapshotUrl: `/api/projects/${projectId}` }, 409); }
    const repository = createRepositoryReader(state.database.pool, session.accountId, projectId);
    const codeRefFacts = await repository.referenceFacts(roadmap?.proposal?.concepts ?? []);
    const checked = validateRoadmap(roadmap?.proposal, { codeRefFacts });
    if (!roadmap || roadmap.status !== 'proposed' || !checked.usable || !checked.proposal || snapshot.performances?.version !== roadmap.performanceVersion) {
      await client.query('ROLLBACK');
      return jsonResponse({ error: 'conflict', message: 'The current roadmap cannot be approved.', conflictType: 'roadmap_not_approvable', factId: projectId }, 409);
    }
    const now = state.clock.now();
    await client.query(`UPDATE project_roadmaps SET status = 'approved', approved_at = $2, approved_performances = $3::jsonb, approved_issues = $4::jsonb WHERE project_id = $1`, [projectId, now, JSON.stringify(snapshot.performances.confirmed), JSON.stringify(checked.issues)]);
    // TUTORPREP: the preparation is over: its conversation stays readable, closed, and the study starts in its own sessions.
    await closePreparationSession(client, projectId, now);
    const next = await readProjectSnapshot(client, session.accountId, projectId);
    if (!next) throw new Error('Project unavailable');
    const event = await appendProjectEvent(client, { projectId, type: 'roadmap_approved', now, causedBy: input.commandId, refs: { projectId }, data: { ...next, asOfSeq: next.asOfSeq + 1 } });
    await offerPretestInTransaction(client, projectId, now, input.commandId);
    const receipt: CompletedReceipt = { status: 'completed', commandId: input.commandId, projectId, refs: { projectId }, seq: event.seq, completedAt: now.toISOString() };
    await client.query(`INSERT INTO commands (account_id, command_id, command_type, payload, project_id, work_id, seq, receipt, accepted_at) VALUES ($1, $2, 'approve_roadmap', $3::jsonb, $4, NULL, $5, $6::jsonb, $7)`, [session.accountId, input.commandId, JSON.stringify(payload), projectId, event.seq, JSON.stringify(receipt), now]);
    await client.query('COMMIT');
    return jsonResponse(receipt);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Roadmap approval failed:', error);
    return errorResponse('command_not_accepted', 'The roadmap could not be approved.', 503);
  } finally { client.release(); }
}
