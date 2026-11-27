import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { reconstructMemory, type RoadmapPatchEffect } from '@mentat/engine';
import { readMemoryObservations } from './learning-progress';
import { readProjectMemoryPolicy } from './memory-policies';

/**
 * V02: a new target revision starts its own memory. A confirmed patch records, at its own event, a snapshot of the memory of every new
 * revision rebuilt from the observations bound to that revision (none yet: `unknown`), so a historical read after the patch shows the
 * revision and a read before it stays identical. The current state (`target_memory_states`) is only written by observations: a revision
 * without any has no row, which reads as unknown (FIXE15). Caller holds the project lock and has appended the event `eventId` with `seq`.
 */
export async function recordRevisionMemory(client: PoolClient, input: { projectId: string; effects: readonly RoadmapPatchEffect[]; eventId: string; seq: number }): Promise<void> {
  const revisions = input.effects.flatMap((effect) => effect.type === 'target_revision_created' ? [{ targetId: effect.targetId, revision: effect.currentRevision }] : []);
  if (revisions.length === 0) return;
  const observations = await readMemoryObservations(client, input.projectId);
  const policy = await readProjectMemoryPolicy(client, input.projectId);
  for (const { targetId, revision } of revisions) {
    const result = await reconstructMemory({ targetId, targetRevision: revision, observations }, policy);
    await client.query(`INSERT INTO memory_snapshots (id, project_id, event_id, event_seq, target_id, target_revision, memory, policy) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)`,
      [randomUUID(), input.projectId, input.eventId, input.seq, targetId, revision, JSON.stringify(result.memory), JSON.stringify(result.policy)]);
  }
}
