import { Value } from '@sinclair/typebox/value';
import { ConfirmRoadmapPatchSchema, type CompletedReceipt } from '@mentat/contract';
import { appendProjectEvent, calculateProjectLearning, canonicalJson, createRepositoryReader, isProjectArchived, persistProjectLearning, recordRevisionMemory, retireItemsForRevisionChange } from '@mentat/db';
import { calculateRoadmapPatch, type RoadmapPatchOperation, type RoadmapProposal } from '@mentat/engine';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, jsonResponse, projectArchivedResponse, readJson } from '../../../../../../src/lib/http';
import { enqueueWork, getRuntime } from '../../../../../../src/lib/runtime';
import { readProjectSnapshot } from '../../../../../../src/lib/projects';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Applies a whole proposed roadmap patch once: rebuilt and revalidated on the current roadmap, then committed atomically. */
export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(projectId)) return errorResponse('not_found', 'Project not found.', 404);
  const input: unknown = await readJson(request);
  if (!Value.Check(ConfirmRoadmapPatchSchema, input)) return errorResponse('invalid_request', 'Provide the patch identity and the expected roadmap version.', 400);
  const payload = { workId: input.workId, expectedRoadmapVersion: input.expectedRoadmapVersion, expectedPatchVersion: input.expectedPatchVersion };
  const client = await state.database.pool.connect();
  let queued: string[] = [];
  let receipt: CompletedReceipt;
  try {
    await client.query('BEGIN');
    const eligibility = await client.query('SELECT id FROM accounts WHERE id = $1 AND deactivated_at IS NULL AND NOT password_change_required FOR SHARE', [session.accountId]);
    if (!eligibility.rowCount) { await client.query('ROLLBACK'); return errorResponse('account_unavailable', 'This account cannot change the project.', 403); }
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([session.accountId, input.commandId])]);
    const project = await client.query('SELECT id FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [projectId, session.accountId]);
    if (!project.rowCount) { await client.query('ROLLBACK'); return errorResponse('not_found', 'Project not found.', 404); }
    if (await isProjectArchived(client, projectId)) { await client.query('ROLLBACK'); return projectArchivedResponse(projectId); }
    const prior = await client.query<{ command_type: string; project_id: string; payload: unknown; receipt: CompletedReceipt }>('SELECT command_type, project_id, payload, receipt FROM commands WHERE account_id = $1 AND command_id = $2', [session.accountId, input.commandId]);
    if (prior.rows[0]) {
      await client.query('ROLLBACK');
      const saved = prior.rows[0];
      if (saved.command_type !== 'confirm_roadmap_patch' || saved.project_id !== projectId || canonicalJson(saved.payload) !== canonicalJson(payload)) return errorResponse('command_id_reused', 'This commandId was already used.', 409);
      return jsonResponse(saved.receipt);
    }
    const snapshot = await readProjectSnapshot(client, session.accountId, projectId);
    if (!snapshot) { await client.query('ROLLBACK'); return errorResponse('not_found', 'Project not found.', 404); }
    const roadmap = snapshot.roadmap;
    if ((roadmap?.version ?? 0) !== input.expectedRoadmapVersion) { await client.query('ROLLBACK'); return jsonResponse({ error: 'stale', message: 'Reload the current roadmap.', currentVersion: roadmap?.version ?? 0, snapshotUrl: `/api/projects/${projectId}` }, 409); }
    const patch = snapshot.roadmapPatch;
    if (!patch || patch.workId !== input.workId || patch.version !== input.expectedPatchVersion) { await client.query('ROLLBACK'); return jsonResponse({ error: 'stale', message: 'Reload the current patch.', currentVersion: patch?.version ?? 0, snapshotUrl: `/api/projects/${projectId}` }, 409); }
    if (!roadmap || roadmap.status !== 'approved' || !roadmap.proposal || patch.status !== 'proposed' || patch.baseVersion !== roadmap.version) {
      await client.query('ROLLBACK');
      return jsonResponse({ error: 'conflict', message: 'This patch can no longer be confirmed.', conflictType: 'roadmap_patch_not_confirmable', factId: patch.workId }, 409);
    }
    // Rebuild and revalidate the whole resulting structure on the current roadmap: a blocking issue applies nothing.
    const operations = patch.operations as RoadmapPatchOperation[];
    const concepts = [...roadmap.proposal.concepts, ...operations.flatMap((operation) => operation.type === 'add_concept' || operation.type === 'merge_concepts' ? [operation.concept] : operation.type === 'split_concept' ? operation.concepts : [])];
    const codeRefFacts = await createRepositoryReader(state.database.pool, session.accountId, projectId).referenceFacts(concepts);
    const rebuilt = calculateRoadmapPatch({ roadmap: roadmap.proposal as RoadmapProposal, operations, now: new Date(patch.createdAt), codeRefFacts });
    // A performance change requested by the learner must end with exactly the requested performances.
    const requested = await client.query<{ performances: { id: string; statement: string }[] | null; repository_snapshot_id: string | null }>(
      `SELECT context->'performanceChange' AS performances, context->'repositoryRefresh'->>'snapshotId' AS repository_snapshot_id
       FROM roadmap_generation_runs WHERE work_id=$1`, [patch.workId]);
    const pinnedCopy = requested.rows[0]?.repository_snapshot_id;
    if (pinnedCopy && pinnedCopy !== snapshot.repositorySource?.snapshot.snapshotId) {
      await client.query('ROLLBACK');
      return jsonResponse({ error: 'conflict', message: 'Questa proposta riguarda una copia precedente del repository.', conflictType: 'roadmap_patch_not_confirmable', factId: patch.workId }, 409);
    }
    const expected = requested.rows[0]?.performances;
    const mismatch = expected && rebuilt.proposal && (rebuilt.proposal.performances.length !== expected.length || expected.some((p) => !rebuilt.proposal!.performances.some((q) => q.id === p.id && q.description === p.statement)));
    if (!rebuilt.committable || !rebuilt.proposal || mismatch) {
      await client.query('ROLLBACK');
      return jsonResponse({ error: 'conflict', message: 'The resulting roadmap has blocking issues.', conflictType: 'roadmap_patch_blocked', factId: patch.workId, issues: rebuilt.validation.issues.filter(({ severity }) => severity === 'blocking') }, 409);
    }
    const now = state.clock.now();
    const nextVersion = roadmap.version + 1;
    const performancesChanged = rebuilt.effects.some(({ type }) => type === 'performance_changed');
    let performanceVersion = roadmap.performanceVersion;
    if (performancesChanged) {
      const confirmed = rebuilt.proposal.performances.map(({ id, description }) => ({ id, statement: description }));
      const updated = await client.query<{ version: number }>('UPDATE project_performance_selections SET version = version + 1, confirmed = $2::jsonb WHERE project_id = $1 RETURNING version', [projectId, JSON.stringify(confirmed)]);
      performanceVersion = updated.rows[0]!.version;
    }
    await client.query(
      `UPDATE project_roadmaps SET version = $2, proposal = $3::jsonb, issues = $4::jsonb, approved_issues = $4::jsonb, performance_version = $5,
         approved_performances = (SELECT confirmed FROM project_performance_selections WHERE project_id = $1)
       WHERE project_id = $1`,
      [projectId, nextVersion, JSON.stringify(rebuilt.proposal), JSON.stringify(rebuilt.validation.issues), performanceVersion],
    );
    await client.query(
      `UPDATE roadmap_patch_proposals SET status = 'applied', applied_at = $2, applied_roadmap_version = $3, applied_command_id = $4,
         previous_roadmap = $5::jsonb, previous_performances = $6::jsonb, effects = $7::jsonb, preview = $8::jsonb, issues = $9::jsonb
       WHERE work_id = $1`,
      [patch.workId, now, nextVersion, input.commandId, JSON.stringify(roadmap.proposal), JSON.stringify(snapshot.performances?.confirmed ?? []),
        JSON.stringify(rebuilt.effects), JSON.stringify(rebuilt.proposal), JSON.stringify(rebuilt.validation.issues)],
    );
    // Esercizi owns the consequences on its pool: same transaction, from the shared revision facts.
    queued = await retireItemsForRevisionChange(client, { accountId: session.accountId, projectId, effects: rebuilt.effects, now, causedBy: input.commandId });
    // The learning read model follows the new structure (counts, needed nodes, «da riconfermare»). Milestones the new structure derives
    // from the stored concessions (a split node whose targets are all learned) are persisted with it: they are no new evidence.
    const learning = await calculateProjectLearning(client, projectId, now);
    if (learning) {
      await persistProjectLearning(client, projectId, learning);
      await client.query(`UPDATE project_learning_cache SET learning = $2::jsonb, last_event_seq = (SELECT COALESCE(max(seq), 0) + 1 FROM project_events WHERE project_id = $1) WHERE project_id = $1`, [projectId, JSON.stringify(learning)]);
    }
    const next = await readProjectSnapshot(client, session.accountId, projectId);
    if (!next) throw new Error('Project unavailable');
    const event = await appendProjectEvent(client, { projectId, type: 'roadmap_patch_applied', now, causedBy: input.commandId, refs: { projectId, workId: patch.workId }, data: { ...next, asOfSeq: next.asOfSeq + 1 } });
    // Every new target revision starts its own memory at this event; the earlier revisions' history is untouched (V02).
    await recordRevisionMemory(client, { projectId, effects: rebuilt.effects, eventId: event.eventId, seq: event.seq });
    receipt = { status: 'completed', commandId: input.commandId, projectId, refs: { projectId, workId: patch.workId }, seq: event.seq, completedAt: now.toISOString() };
    await client.query(`INSERT INTO commands (account_id, command_id, command_type, payload, project_id, work_id, seq, receipt, accepted_at) VALUES ($1, $2, 'confirm_roadmap_patch', $3::jsonb, $4, NULL, $5, $6::jsonb, $7)`, [session.accountId, input.commandId, JSON.stringify(payload), projectId, event.seq, JSON.stringify(receipt), now]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Roadmap patch confirmation failed:', error);
    return errorResponse('command_not_accepted', 'The patch could not be confirmed.', 503);
  } finally { client.release(); }
  // Replacement preparations are durable work items: a lost enqueue is recovered by the worker's dispatcher.
  for (const workId of queued) await enqueueWork(state, workId).catch(() => undefined);
  return jsonResponse(receipt);
}
