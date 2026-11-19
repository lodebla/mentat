import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { createRepositoryReader } from './repository-tools';
import type { CodeRef } from '@mentat/engine';

/** Requests and their worker jobs commit with the original Tutor message. */
export async function requestStaticArtifacts(client: PoolClient, input: { entryId: string; sessionId: string; projectId: string; accountId: string; seq: number; now: Date; requests: readonly { type: 'diagram' | 'chart' | 'interactive_chart'; goal: string; codeRefs?: readonly CodeRef[] }[]; step?: { blockId: string; index: number } }): Promise<void> {
  for (const request of input.requests) {
    const resolved = await createRepositoryReader(client, input.accountId, input.projectId).resolveReferences(request);
    if (resolved.error) throw new Error(resolved.error);
    const id = randomUUID();
    await client.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at) VALUES ($1,$2,$1,$3,'generate_artifact','accepted',$4,$5)`, [id, input.accountId, input.projectId, input.seq, input.now]);
    await client.query(`INSERT INTO static_artifacts (id,work_id,entry_id,session_id,project_id,type,goal,citations,block_id,step_index) VALUES ($1,$1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9)`, [id, input.entryId, input.sessionId, input.projectId, request.type, request.goal, JSON.stringify(resolved.citations), input.step?.blockId ?? null, input.step?.index ?? null]);
  }
}
