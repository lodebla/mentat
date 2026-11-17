import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { CodeRef } from '@mentat/engine';
import { appendProjectEvent, runCommand, storeCommand, type CommandOutcome } from './assessment';
import { createRepositoryReader } from './repository-tools';
import { requestStaticArtifacts } from './static-artifacts';
import { readConversation } from './tutor-conversation';

type DiagramRequest = { type: 'diagram' | 'chart'; goal: string; codeRefs?: readonly CodeRef[] };
/** The contents of a Mentat block as the Tutor wrote them, already checked against the catalogue limits. */
export type TutorBlockContent =
  | { readonly type: 'steps'; readonly steps: readonly { readonly text: string; readonly artifacts?: readonly DiagramRequest[]; readonly codeRefs?: readonly CodeRef[] }[] }
  | { readonly type: 'compare'; readonly alternatives: readonly string[]; readonly criteria: readonly string[]; readonly cells: readonly (readonly string[])[] };

/**
 * Publishes a block in the same transaction as its message. Step references are verified on the copy
 * and shown from it; step diagrams go through the generator checks of static artifacts.
 */
export async function publishTutorBlock(client: PoolClient, input: { entryId: string; sessionId: string; projectId: string; accountId: string; seq: number; now: Date; block: TutorBlockContent; semanticSummary: string }): Promise<void> {
  const id = randomUUID();
  const { block } = input;
  const reader = createRepositoryReader(client, input.accountId, input.projectId);
  const content = block.type === 'compare'
    ? { alternatives: block.alternatives, criteria: block.criteria, cells: block.cells }
    : { steps: await Promise.all(block.steps.map(async (step) => {
      const resolved = await reader.resolveReferences({ codeRefs: step.codeRefs ?? [] });
      if (resolved.error) throw new Error(resolved.error);
      return { text: step.text, ...(resolved.citations.length ? { citations: resolved.citations } : {}) };
    })) };
  await client.query('INSERT INTO tutor_blocks (id, entry_id, session_id, project_id, type, content, semantic_summary) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)',
    [id, input.entryId, input.sessionId, input.projectId, block.type, JSON.stringify(content), input.semanticSummary]);
  if (block.type === 'steps') {
    for (const [index, step] of block.steps.entries()) {
      await requestStaticArtifacts(client, { entryId: input.entryId, sessionId: input.sessionId, projectId: input.projectId, accountId: input.accountId, seq: input.seq, now: input.now, requests: step.artifacts ?? [], step: { blockId: id, index } });
    }
  }
}

/**
 * Records the step the learner reached as a new versioned `ArtifactEvent`. The block state is the
 * latest event; it is context for the Tutor and never evidence.
 */
export async function recordArtifactInteraction(pool: Pool, input: { accountId: string; projectId: string; commandId: string; artifactId: string; step: number; now: Date }): Promise<CommandOutcome> {
  const { accountId, projectId, commandId, artifactId, step, now } = input;
  return runCommand(pool, { accountId, projectId, commandId, commandType: 'record_artifact_interaction', payload: { artifactId, step }, now }, async (scope) => {
    const block = await scope.client.query<{ session_id: string; type: string; steps: number | null }>(
      `SELECT b.session_id, b.type, jsonb_array_length(b.content->'steps') AS steps FROM tutor_blocks b
       JOIN projects p ON p.id=b.project_id WHERE b.id=$1 AND b.project_id=$2 AND p.account_id=$3 FOR UPDATE OF b`, [artifactId, projectId, accountId]);
    const row = block.rows[0];
    if (!row) return { kind: 'not_found' };
    if (row.type !== 'steps' || row.steps === null) return { kind: 'invalid_request', message: 'Only step blocks record a reached step.' };
    if (step > row.steps) return { kind: 'invalid_request', message: `The block has ${row.steps} steps.` };
    const recorded = await scope.client.query<{ version: number }>(
      `INSERT INTO artifact_events (id, artifact_id, project_id, version, kind, value, created_at)
       SELECT $1, $2, $3, COALESCE(max(version),0)+1, 'step_reached', $4::jsonb, $5 FROM artifact_events WHERE artifact_id=$2 RETURNING version`,
      [randomUUID(), artifactId, projectId, JSON.stringify({ step }), now]);
    const version = recorded.rows[0]!.version;
    const refs = { projectId, sessionId: row.session_id, artifactId };
    const event = await appendProjectEvent(scope.client, { projectId, sessionId: row.session_id, type: 'conversation_updated', now, causedBy: commandId, refs,
      data: await readConversation(scope.client, projectId, row.session_id) });
    const receipt = { status: 'completed', commandId, projectId, refs, seq: event.seq, completedAt: now.toISOString(), step, version };
    await storeCommand(scope, receipt, event.seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
  });
}
