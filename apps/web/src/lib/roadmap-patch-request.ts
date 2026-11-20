import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { AcceptedReceipt, ProjectSnapshot } from '@mentat/contract';
import { appendProjectEvent } from '@mentat/db';
import { readLimits } from '../../../../packages/instance/src/limits';

type Performance = NonNullable<ProjectSnapshot['performances']>['confirmed'][number];

/**
 * Records a patch request against the approved roadmap and its generation work, inside the caller's transaction.
 * `performances`, when given, is the learner's new list of approved performances: the patch must end with exactly that list.
 * Without it, a revision of a proposal that is not applied yet keeps the list the learner selected for that proposal.
 */
export async function acceptRoadmapPatchRequest(client: PoolClient, input: {
  accountId: string; projectId: string; commandId: string; commandType: string; payload: unknown; now: Date;
  snapshot: ProjectSnapshot; request: string; performances?: readonly Performance[];
}): Promise<{ workId: string; receipt: AcceptedReceipt }> {
  const { snapshot, now, projectId } = input;
  const roadmap = snapshot.roadmap!;
  const previous = snapshot.roadmapPatch;
  const workId = randomUUID();
  const version = (previous?.version ?? 0) + 1;
  const view = { workId, version, baseVersion: roadmap.version, previousWorkId: previous?.workId ?? null, request: input.request, status: 'pending' as const, operations: [], effects: [], preview: null, issues: [], failure: null, createdAt: now.toISOString(), completedAt: null, appliedAt: null, appliedRoadmapVersion: null };
  const event = await appendProjectEvent(client, { projectId, type: 'roadmap_patch_requested', now, causedBy: input.commandId, refs: { projectId, workId }, data: { ...snapshot, roadmapPatch: view, asOfSeq: snapshot.asOfSeq + 1 } });
  const receipt: AcceptedReceipt = { status: 'accepted', commandId: input.commandId, workId, projectId, refs: { projectId, workId }, seq: event.seq, acceptedAt: now.toISOString() };
  await client.query(`INSERT INTO commands (account_id, command_id, command_type, payload, project_id, work_id, seq, receipt, accepted_at) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8::jsonb, $9)`, [input.accountId, input.commandId, input.commandType, JSON.stringify(input.payload), projectId, workId, event.seq, JSON.stringify(receipt), now]);
  await client.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at) VALUES ($1, $2, $3, $4, 'generate_roadmap', 'accepted', $5, $6)`, [workId, input.accountId, input.commandId, projectId, event.seq, now]);
  const inherited = input.performances || !previous || previous.status === 'applied' ? undefined
    : (await client.query<{ performances: Performance[] | null }>("SELECT context->'performanceChange' AS performances FROM roadmap_generation_runs WHERE work_id = $1", [previous.workId])).rows[0]?.performances ?? undefined;
  const performanceChange = input.performances ?? inherited;
  const context = { kind: 'patch', roadmap: roadmap.proposal, performances: snapshot.performances!.confirmed, request: input.request, previousPatch: previous ?? null, createdAt: now.toISOString(), ...(performanceChange ? { performanceChange } : {}) };
  await client.query(`INSERT INTO roadmap_generation_runs (work_id, project_id, context, performance_version, roadmap_version, max_restarts, cycle_id) VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7)`, [workId, projectId, JSON.stringify(context), snapshot.performances!.version, roadmap.version, Math.min(1, Math.max(0, readLimits().roadmapRestarts)), randomUUID()]);
  await client.query(`INSERT INTO roadmap_patch_proposals (work_id, project_id, version, base_version, previous_work_id, request, status, created_at) VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7)`, [workId, projectId, version, roadmap.version, previous?.workId ?? null, input.request, now]);
  return { workId, receipt };
}
