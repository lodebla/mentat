import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { reconstructMemory, type RoadmapPatchEffect } from '@mentat/engine';
import { readMemoryObservations } from './learning-progress';

/**
 * V02: a new target revision starts its own memory. A confirmed patch records, at its own event, the memory of every new revision
 * rebuilt from the observations bound to that revision (none yet: `unknown`), so a historical read after the patch shows the revision
 * and a read before it stays identical. Caller holds the project lock and has appended the event `eventId` with `seq`.
 */
export async function recordRevisionMemory(client: PoolClient, input: { projectId: string; effects: readonly RoadmapPatchEffect[]; eventId: string; seq: number }): Promise<void> {
  const revisions = input.effects.flatMap((effect) => effect.type === 'target_revision_created' ? [{ targetId: effect.targetId, revision: effect.currentRevision }] : []);
  if (revisions.length === 0) return;
  const observations = await readMemoryObservations(client, input.projectId);
  for (const { targetId, revision } of revisions) {
    const result = await reconstructMemory({ targetId, targetRevision: revision, observations });
    await client.query(`INSERT INTO target_memory_states (project_id, target_id, target_revision, last_event_seq, memory, policy) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)
      ON CONFLICT (project_id, target_id, target_revision) DO UPDATE SET last_event_seq = EXCLUDED.last_event_seq, memory = EXCLUDED.memory, policy = EXCLUDED.policy`,
      [input.projectId, targetId, revision, input.seq, JSON.stringify(result.memory), JSON.stringify(result.policy)]);
    await client.query(`INSERT INTO memory_snapshots (id, project_id, event_id, event_seq, target_id, target_revision, memory, policy) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)`,
      [randomUUID(), input.projectId, input.eventId, input.seq, targetId, revision, JSON.stringify(result.memory), JSON.stringify(result.policy)]);
  }
}
