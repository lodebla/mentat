import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { GenerateRoadmapRequestSchema, type AcceptedReceipt } from '@mentat/contract';
import { appendProjectEvent, canonicalJson, isProjectArchived } from '@mentat/db';
import { readLimits } from '../../../../../../../../packages/instance/src/limits';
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
  if (!Value.Check(GenerateRoadmapRequestSchema, input) || (input.modification && input.expectedRoadmapVersion === undefined)) return errorResponse('invalid_request', 'Provide valid performance and proposal versions.', 400);
  const payload = { expectedPerformanceVersion: input.expectedPerformanceVersion, ...(input.expectedRoadmapVersion !== undefined ? { expectedRoadmapVersion: input.expectedRoadmapVersion } : {}), ...(input.modification ? { modification: input.modification } : {}) };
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
    if (await isProjectArchived(client, projectId)) { await client.query('ROLLBACK'); return projectArchivedResponse(projectId); }
    const previous = await client.query<{ command_type: string; project_id: string; payload: unknown; receipt: AcceptedReceipt; work_id: string }>('SELECT command_type, project_id, payload, receipt, work_id FROM commands WHERE account_id = $1 AND command_id = $2', [session.accountId, input.commandId]);
    if (previous.rows[0]) {
      const saved = previous.rows[0];
      await client.query('ROLLBACK');
      if (saved.command_type !== 'generate_roadmap' || saved.project_id !== projectId || canonicalJson(saved.payload) !== canonicalJson(payload)) return errorResponse('command_id_reused', 'This commandId was already used.', 409);
      receipt = saved.receipt;
      workId = saved.work_id;
    } else {
      const snapshot = await readProjectSnapshot(client, session.accountId, projectId);
      if (!snapshot) { await client.query('ROLLBACK'); return errorResponse('not_found', 'Project not found.', 404); }
      const performanceVersion = snapshot.performances?.version ?? 0;
      if (performanceVersion !== input.expectedPerformanceVersion) { await client.query('ROLLBACK'); return jsonResponse({ error: 'stale', message: 'Reload the current performances.', currentVersion: performanceVersion, snapshotUrl: `/api/projects/${projectId}` }, 409); }
      if (input.expectedRoadmapVersion !== undefined && input.expectedRoadmapVersion !== (snapshot.roadmap?.version ?? 0)) { await client.query('ROLLBACK'); return jsonResponse({ error: 'stale', message: 'Reload the current roadmap.', currentVersion: snapshot.roadmap?.version ?? 0, snapshotUrl: `/api/projects/${projectId}` }, 409); }
      if (input.modification && snapshot.roadmap?.status !== 'proposed') { await client.query('ROLLBACK'); return jsonResponse({ error: 'conflict', message: 'There is no proposal to modify.', conflictType: 'roadmap_unavailable', factId: projectId }, 409); }
      if (snapshot.status !== 'ready' || !snapshot.performances?.confirmed.length || snapshot.roadmap?.status === 'approved') { await client.query('ROLLBACK'); return jsonResponse({ error: 'conflict', message: 'Confirmed performances are required and the roadmap must not be approved.', conflictType: 'roadmap_unavailable', factId: projectId }, 409); }
      if (snapshot.repositoryImport && !snapshot.repositorySource) { await client.query('ROLLBACK'); return jsonResponse({ error: 'conflict', message: 'Import the repository successfully before generating its roadmap.', conflictType: 'repository_unavailable', factId: projectId }, 409); }
      const now = state.clock.now();
      const version = (snapshot.roadmap?.version ?? 0) + 1;
      await client.query(`INSERT INTO project_roadmaps (project_id, version, status, performance_version) VALUES ($1, $2, 'pending', $3) ON CONFLICT (project_id) DO UPDATE SET version = $2, status = 'pending', performance_version = $3, proposal = NULL, issues = '[]'::jsonb, failure = NULL`, [projectId, version, performanceVersion]);
      const next = await readProjectSnapshot(client, session.accountId, projectId);
      if (!next) throw new Error('Project unavailable');
      const event = await appendProjectEvent(client, { projectId, type: 'roadmap_generation_accepted', now, causedBy: input.commandId, refs: { projectId, workId }, data: { ...next, asOfSeq: next.asOfSeq + 1 } });
      receipt = { status: 'accepted', commandId: input.commandId, workId, projectId, refs: { projectId, workId }, seq: event.seq, acceptedAt: now.toISOString() };
      await client.query(`INSERT INTO commands (account_id, command_id, command_type, payload, project_id, work_id, seq, receipt, accepted_at) VALUES ($1, $2, 'generate_roadmap', $3::jsonb, $4, $5, $6, $7::jsonb, $8)`, [session.accountId, input.commandId, JSON.stringify(payload), projectId, workId, event.seq, JSON.stringify(receipt), now]);
      await client.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at) VALUES ($1, $2, $3, $4, 'generate_roadmap', 'accepted', $5, $6)`, [workId, session.accountId, input.commandId, projectId, event.seq, now]);
      await client.query(`INSERT INTO roadmap_generation_runs (work_id, project_id, context, performance_version, roadmap_version, max_restarts, cycle_id) VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7)`, [workId, projectId, JSON.stringify({ topic: snapshot.topic, goal: snapshot.goal, repository: snapshot.repositorySource, performances: snapshot.performances.confirmed, diagnostic: snapshot.performances.diagnostic, estimatedStartingPoint: snapshot.performances.estimatedStartingPoint, previousProposal: snapshot.roadmap?.proposal, modification: input.modification }), performanceVersion, version, Math.min(1, Math.max(0, readLimits().roadmapRestarts)), randomUUID()]);
      await client.query('UPDATE project_roadmaps SET current_work_id = $2 WHERE project_id = $1', [projectId, workId]);
      await client.query('COMMIT');
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Roadmap generation command failed:', error);
    return errorResponse('command_not_accepted', 'The roadmap could not be requested.', 503);
  } finally { client.release(); }
  try { await enqueueWork(state, workId); } catch { return errorResponse('queue_unavailable', 'Retry this command with the same commandId.', 503); }
  return jsonResponse(receipt, 202);
}
