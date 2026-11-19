import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { CodeRef } from '@mentat/engine';
import { appendProjectEvent, runCommand, storeCommand, type CommandOutcome } from './assessment';
import { createRepositoryReader } from './repository-tools';
import { requestStaticArtifacts } from './static-artifacts';
import { readConversation } from './tutor-conversation';

type DiagramRequest = { type: 'diagram' | 'chart' | 'interactive_chart'; goal: string; codeRefs?: readonly CodeRef[] };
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

type ControlValue = number | string | boolean;
type StoredControl = { kind: 'slider'; name: string; min: number; max: number; step: number; initial: number } | { kind: 'menu'; name: string; options: ControlValue[]; initial: ControlValue };

/** Why the values are not a state of the chart, or `undefined` when every control has an admitted value. */
function controlValuesProblem(controls: readonly StoredControl[], values: Readonly<Record<string, ControlValue>>): string | undefined {
  const names = Object.keys(values);
  if (names.length !== controls.length || controls.some((control) => !(control.name in values))) return `Give a value for every control: ${controls.map((control) => control.name).join(', ')}.`;
  for (const control of controls) {
    const value = values[control.name];
    if (control.kind === 'menu') {
      if (!control.options.some((option) => option === value)) return `«${control.name}» must be one of its options.`;
      continue;
    }
    const position = typeof value === 'number' ? (value - control.min) / control.step : Number.NaN;
    if (typeof value !== 'number' || value < control.min || value > control.max || Math.abs(position - Math.round(position)) > 1e-6) return `«${control.name}» must be a position of its slider.`;
  }
  return undefined;
}

/**
 * Records the learner's interaction as a new versioned `ArtifactEvent`: the step reached in a block, or the
 * control values of an interactive chart. The state is the latest event; it is context for the Tutor and never evidence.
 */
export async function recordArtifactInteraction(pool: Pool, input: { accountId: string; projectId: string; commandId: string; artifactId: string; now: Date } & ({ step: number; values?: undefined } | { values: Readonly<Record<string, ControlValue>>; step?: undefined })): Promise<CommandOutcome> {
  const { accountId, projectId, commandId, artifactId, now } = input;
  const payload = input.values === undefined ? { artifactId, step: input.step } : { artifactId, values: input.values };
  return runCommand(pool, { accountId, projectId, commandId, commandType: 'record_artifact_interaction', payload, now }, async (scope) => {
    let sessionId: string;
    let event: { column: 'artifact_id' | 'chart_id'; kind: 'step_reached' | 'controls_set'; value: object };
    if (input.values !== undefined) {
      const chart = await scope.client.query<{ session_id: string; type: string; status: string; fixed_fallback: boolean; controls: StoredControl[] | null }>(
        `SELECT s.session_id, s.type, s.status, s.fixed_fallback, s.controls FROM static_artifacts s
         JOIN projects p ON p.id=s.project_id WHERE s.id=$1 AND s.project_id=$2 AND p.account_id=$3 FOR UPDATE OF s`, [artifactId, projectId, accountId]);
      const row = chart.rows[0];
      if (!row) return { kind: 'not_found' };
      if (row.type !== 'interactive_chart' || row.status !== 'ready' || row.fixed_fallback || !row.controls) return { kind: 'invalid_request', message: 'Only a published interactive chart records control values.' };
      const problem = controlValuesProblem(row.controls, input.values);
      if (problem) return { kind: 'invalid_request', message: problem };
      sessionId = row.session_id;
      event = { column: 'chart_id', kind: 'controls_set', value: { values: input.values } };
    } else {
      const block = await scope.client.query<{ session_id: string; type: string; steps: number | null }>(
        `SELECT b.session_id, b.type, jsonb_array_length(b.content->'steps') AS steps FROM tutor_blocks b
         JOIN projects p ON p.id=b.project_id WHERE b.id=$1 AND b.project_id=$2 AND p.account_id=$3 FOR UPDATE OF b`, [artifactId, projectId, accountId]);
      const row = block.rows[0];
      if (!row) return { kind: 'not_found' };
      if (row.type !== 'steps' || row.steps === null) return { kind: 'invalid_request', message: 'Only step blocks record a reached step.' };
      if (input.step > row.steps) return { kind: 'invalid_request', message: `The block has ${row.steps} steps.` };
      sessionId = row.session_id;
      event = { column: 'artifact_id', kind: 'step_reached', value: { step: input.step } };
    }
    const recorded = await scope.client.query<{ version: number }>(
      `INSERT INTO artifact_events (id, ${event.column}, project_id, version, kind, value, created_at)
       SELECT $1, $2, $3, COALESCE(max(version),0)+1, $6::text, $4::jsonb, $5 FROM artifact_events WHERE ${event.column}=$2 RETURNING version`,
      [randomUUID(), artifactId, projectId, JSON.stringify(event.value), now, event.kind]);
    const version = recorded.rows[0]!.version;
    const refs = { projectId, sessionId, artifactId };
    const appended = await appendProjectEvent(scope.client, { projectId, sessionId, type: 'conversation_updated', now, causedBy: commandId, refs,
      data: await readConversation(scope.client, projectId, sessionId) });
    const receipt = { status: 'completed', commandId, projectId, refs, seq: appended.seq, completedAt: now.toISOString(), ...(input.values === undefined ? { step: input.step } : { values: input.values }), version };
    await storeCommand(scope, receipt, appended.seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
  });
}
