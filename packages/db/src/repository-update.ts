import type { PoolClient } from 'pg';
import { renewCodeLinkedTargets, type RoadmapPatchEffect, type RoadmapProposal } from '@mentat/engine';
import { retireItemsForRevisionChange } from './exercise-retirement';
import { calculateProjectLearning, persistProjectLearning } from './learning-progress';

/**
 * G17: the targets linked to the code follow the project to its new copy, inside the transaction that installs it (the caller holds the
 * project lock), so no read sees the new code with the old revisions. Every code-linked target of the approved roadmap gets a new revision
 * to reconfirm; Esercizi retires the items of the superseded revisions and asks for replacements, and the learning read model follows the
 * new structure from the stored concessions, so `learned` and granted access stay. Returns the revision effects (the caller records the
 * memory of the new revisions at its event) and the replacement preparations to queue after the commit.
 */
export async function renewCodeLinkedRevisions(
  client: PoolClient,
  input: { readonly accountId: string; readonly projectId: string; readonly now: Date; readonly causedBy: string },
): Promise<{ effects: readonly RoadmapPatchEffect[]; queued: string[] }> {
  const roadmap = await client.query<{ status: string; proposal: RoadmapProposal | null }>(
    'SELECT status, proposal FROM project_roadmaps WHERE project_id = $1 FOR UPDATE',
    [input.projectId],
  );
  const current = roadmap.rows[0];
  if (current?.status !== 'approved' || !current.proposal) return { effects: [], queued: [] };
  // An earlier refresh removed invalid citations, not the objective. A confirmed replacement receives a different target ID.
  const uncited = new Set(current.proposal.concepts.filter(({ codeRefs }) => !codeRefs?.length).map(({ id }) => id));
  const uncitedTargetIds = current.proposal.targets.filter(({ conceptId }) => uncited.has(conceptId)).map(({ id }) => id);
  const retained = uncitedTargetIds.length ? await client.query<{ id: string }>(`
    SELECT DISTINCT target->>'id' AS id
    FROM roadmap_generation_runs r
    CROSS JOIN LATERAL jsonb_array_elements(r.context->'roadmap'->'targets') target
    WHERE r.project_id=$1 AND r.context->>'kind'='repository_refresh'
      AND target->>'id'=ANY($2::text[])
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(r.context->'repositoryRefresh'->'affectedConcepts') affected
        WHERE affected->>'conceptId'=target->>'conceptId')`, [input.projectId, uncitedTargetIds]) : null;
  const renewed = renewCodeLinkedTargets({ roadmap: current.proposal, now: input.now, ...(retained ? { retainedTargetIds: retained.rows.map(({ id }) => id) } : {}) });
  if (renewed.effects.length === 0) return { effects: [], queued: [] };
  await client.query('UPDATE project_roadmaps SET version = version + 1, proposal = $2::jsonb WHERE project_id = $1', [input.projectId, JSON.stringify(renewed.proposal)]);
  const queued = await retireItemsForRevisionChange(client, {
    accountId: input.accountId, projectId: input.projectId, effects: renewed.effects, now: input.now, causedBy: input.causedBy,
  });
  const learning = await calculateProjectLearning(client, input.projectId, input.now);
  if (learning) {
    await persistProjectLearning(client, input.projectId, learning);
    await client.query(
      `UPDATE project_learning_cache SET learning = $2::jsonb, last_event_seq = (SELECT COALESCE(max(seq), 0) + 1 FROM project_events WHERE project_id = $1)
       WHERE project_id = $1`,
      [input.projectId, JSON.stringify(learning)],
    );
  }
  return { effects: renewed.effects, queued };
}
