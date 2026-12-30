import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { RecordArtifactInteractionRequest } from '@mentat/contract';
import type { CodeRef } from '@mentat/engine';
import { isSliderPosition } from '../../artifacts/src/slider-grid';
import { validLabState } from '../../artifacts/src/lab-state';
import { appendProjectEvent, runCommand, storeCommand, type CommandOutcome } from './assessment';
import { recordStudyActivity, sessionTargetIds } from './study-activity';
import { accountNow } from './test-qa';
import { createRepositoryReader } from './repository-tools';
import { requestStaticArtifacts } from './static-artifacts';
import { readConversation } from './tutor-conversation';
import { ARTIFACT_CONTENT_VERSION } from './tutor-artifact-reuse';

type DiagramRequest = { type: 'diagram' | 'chart' | 'interactive_chart'; goal: string; codeRefs?: readonly CodeRef[] };
/** The contents of a Mentat block as the Tutor wrote them, already checked against the catalogue limits. */
export type TutorBlockContent =
  | { readonly type: 'steps'; readonly steps: readonly { readonly text: string; readonly artifacts?: readonly DiagramRequest[]; readonly codeRefs?: readonly CodeRef[] }[] }
  | { readonly type: 'compare'; readonly alternatives: readonly string[]; readonly criteria: readonly string[]; readonly cells: readonly (readonly string[])[] }
  | { readonly type: 'predict'; readonly question: string; readonly options: readonly string[]; readonly reveal: { readonly text: string; readonly artifacts?: readonly DiagramRequest[]; readonly chart?: DiagramRequest } };

/**
 * Publishes a block in the same transaction as its message. Step references are verified on the copy
 * and shown from it; step diagrams and the visuals of a revealed result go through the generator checks
 * of static artifacts. A prediction's result is stored with it but the snapshot shows it only after the choice.
 */
export async function publishTutorBlock(client: PoolClient, input: { entryId: string; sessionId: string; projectId: string; accountId: string; seq: number; now: Date; block: TutorBlockContent; semanticSummary: string }): Promise<void> {
  const id = randomUUID();
  const { block } = input;
  const reader = createRepositoryReader(client, input.accountId, input.projectId);
  const content = block.type === 'compare'
    ? { alternatives: block.alternatives, criteria: block.criteria, cells: block.cells }
    : block.type === 'predict'
      ? { question: block.question, options: block.options, reveal: { text: block.reveal.text } }
      : { steps: await Promise.all(block.steps.map(async (step) => {
        const resolved = await reader.resolveReferences({ codeRefs: step.codeRefs ?? [] });
        if (resolved.error) throw new Error(resolved.error);
        return { text: step.text, ...(resolved.citations.length ? { citations: resolved.citations } : {}) };
      })) };
  await client.query('INSERT INTO tutor_blocks (id, entry_id, session_id, project_id, type, content, semantic_summary) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)',
    [id, input.entryId, input.sessionId, input.projectId, block.type, JSON.stringify(content), input.semanticSummary]);
  const scope = { entryId: input.entryId, sessionId: input.sessionId, projectId: input.projectId, accountId: input.accountId, seq: input.seq, now: input.now };
  if (block.type === 'steps') {
    for (const [index, step] of block.steps.entries()) {
      await requestStaticArtifacts(client, { ...scope, requests: step.artifacts ?? [], block: { blockId: id, step: index } });
    }
  }
  if (block.type === 'predict') {
    await requestStaticArtifacts(client, { ...scope, requests: [...block.reveal.artifacts ?? [], ...block.reveal.chart ? [block.reveal.chart] : []], block: { blockId: id, reveal: true } });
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
    if (!isSliderPosition(control, value)) return `«${control.name}» must be a position of its slider.`;
  }
  return undefined;
}

/** What the learner did with a block: reached a step, set the controls of a chart, or chose a prediction (option counted from 1). */
export type ArtifactInteraction = { step: number; values?: undefined; choice?: undefined }
  | { values: Readonly<Record<string, ControlValue>>; sessionId?: string; expectedVersion?: number; step?: undefined; choice?: undefined }
  | { choice: number; step?: undefined; values?: undefined };

/**
 * Records the learner's interaction as a new versioned `ArtifactEvent`: the step reached in a block, the control
 * values of an interactive chart, or the choice of a prediction. The state is the latest event; it is context for
 * the Tutor and never evidence. The first confirmed choice of a prediction is final: the same choice again is
 * acknowledged without a new event, a different one is refused with a conflict and never overwrites it.
 */
type OutcomeInput = Extract<RecordArtifactInteractionRequest, { kind: string }>;
type InteractionScope = { accountId: string; projectId: string; now: Date };
const REPORT_ACKNOWLEDGEMENT = 'Grazie, non lo userò più';

async function recordDisplayOutcome(pool: Pool, input: InteractionScope & OutcomeInput): Promise<CommandOutcome> {
  const { accountId, projectId, commandId, artifactId, now, kind, version } = input;
  const value = kind === 'report' ? { reason: input.value.reason, ...(input.value.text?.trim() ? { text: input.value.text.trim() } : {}) } : {};
  const sessionId = kind === 'displayed' ? input.sessionId : undefined;
  const payload = { artifactId, kind, version, value, ...(sessionId ? { sessionId } : {}) };
  return runCommand(pool, { accountId, projectId, commandId, commandType: 'record_artifact_interaction', payload, now }, async (scope) => {
    // Every published version is immutable: an outcome names the one the browser showed, even if a newer one followed.
    const found = await scope.client.query<{ session_id: string; visual: boolean; lab: boolean; content_version: number }>(
      `WITH active AS (
         SELECT id FROM learning_sessions WHERE project_id=$2 AND account_id=$3 AND status='active'
       ), uses AS (
         SELECT r.static_id, r.block_id FROM tutor_artifact_reuses r JOIN tutor_entries e ON e.id=r.entry_id JOIN active a ON a.id=e.session_id
       )
       SELECT a.id AS session_id, true AS visual, s.type IN ('interactive','animation') AS lab, s.content_version FROM static_artifacts s CROSS JOIN active a
       WHERE s.id=$1 AND s.project_id=$2 AND s.status='ready' AND s.retired_at IS NULL
         AND (s.session_id=a.id OR EXISTS (SELECT 1 FROM uses WHERE static_id=s.id OR block_id=s.block_id))
         AND NOT EXISTS (SELECT 1 FROM tutor_blocks b WHERE b.id=s.block_id AND (
           b.type='predict' AND NOT EXISTS (SELECT 1 FROM artifact_events x WHERE x.artifact_id=b.id AND x.kind='prediction_chosen' AND x.presentation_session_id=a.id)
           OR b.type='steps' AND s.step_index IS DISTINCT FROM COALESCE((SELECT (x.value->>'step')::int-1
             FROM artifact_events x WHERE x.artifact_id=b.id AND x.kind='step_reached' AND x.presentation_session_id=a.id ORDER BY x.version DESC LIMIT 1), 0)))
       UNION ALL
       SELECT a.id, false, false, ${ARTIFACT_CONTENT_VERSION} FROM tutor_blocks b CROSS JOIN active a
       WHERE b.id=$1 AND b.project_id=$2 AND (b.session_id=a.id OR EXISTS (SELECT 1 FROM uses WHERE block_id=b.id))`,
      [artifactId, projectId, accountId]);
    const artifact = found.rows[0];
    if (artifact && version > artifact.content_version) return { kind: 'invalid_request', message: 'This artifact version was not published.' };
    if (!artifact) return { kind: 'not_found' };
    if (!artifact.visual && kind === 'browser_failure') return { kind: 'invalid_request', message: 'Only a graphic can fail to render.' };
    if (artifact.lab && kind === 'browser_failure') return { kind: 'invalid_request', message: 'A local error does not retire a laboratory.' };
    if (kind === 'displayed' && artifact.lab !== !!sessionId) return { kind: 'invalid_request', message: 'A presentation session is required only for a laboratory.' };
    if (sessionId && sessionId !== artifact.session_id) return { kind: 'conflict', conflictType: 'lab_changed', factId: artifactId, message: 'La sessione di studio è cambiata.' };
    const column = artifact.visual ? 'chart_id' : 'artifact_id';
    const prior = await scope.client.query<{ kind: string; version: number }>(
      `SELECT kind, version FROM artifact_events WHERE ${column}=$1 AND
        (kind IN ('report','browser_failure') OR (kind=$2 AND presentation_session_id=$3)) ORDER BY version DESC LIMIT 1`,
      [artifactId, kind, artifact.session_id]);
    const existing = prior.rows[0];
    if (existing && existing.kind !== kind) return { kind: 'invalid_request', message: 'This artifact can no longer be used.' };
    const recorded = existing ?? (await scope.client.query<{ version: number }>(
      `INSERT INTO artifact_events (id, ${column}, project_id, version, kind, value, created_at, content_version, presentation_session_id, display_state)
       SELECT $1,$2,$3,COALESCE(max(version),0)+1,$4,$5::jsonb,$6,$7,$8,$9 FROM artifact_events WHERE ${column}=$2 RETURNING version`,
      [randomUUID(), artifactId, projectId, kind, JSON.stringify(value), now, version, artifact.session_id,
        kind === 'browser_failure' ? 'not_displayed' : 'displayed'])).rows[0]!;
    const refs = { projectId, sessionId: artifact.session_id, artifactId };
    const appended = await appendProjectEvent(scope.client, { projectId, sessionId: artifact.session_id, type: 'conversation_updated', now, causedBy: commandId,
      refs, data: await readConversation(scope.client, projectId, artifact.session_id) });
    const receipt = { status: 'completed', commandId, projectId, refs, seq: appended.seq, completedAt: now.toISOString(), version: recorded.version,
      ...(kind === 'report' ? { message: REPORT_ACKNOWLEDGEMENT } : {}) };
    await storeCommand(scope, receipt, appended.seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
  });
}

export async function recordArtifactInteraction(pool: Pool, input: InteractionScope & (OutcomeInput | ({ commandId: string; artifactId: string } & ArtifactInteraction))): Promise<CommandOutcome> {
  if ('kind' in input) return recordDisplayOutcome(pool, input);
  const { accountId, projectId, commandId, artifactId, now } = input;
  const payload = input.values !== undefined ? { artifactId, values: input.values,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}) }
    : input.choice !== undefined ? { artifactId, choice: input.choice } : { artifactId, step: input.step };
  return runCommand(pool, { accountId, projectId, commandId, commandType: 'record_artifact_interaction', payload, now }, async (scope) => {
    let sessionId: string;
    let event: { column: 'artifact_id' | 'chart_id'; kind: 'step_reached' | 'controls_set' | 'prediction_chosen'; value: object; contentVersion: number } | { existing: number };
    if (input.values !== undefined) {
      // The visuals of a prediction's result are not reachable before its choice.
      const chart = await scope.client.query<{ session_id: string; type: string; status: string; fixed_fallback: boolean; controls: StoredControl[] | null; content_version: number; controls_version: number }>(
        `SELECT a.id AS session_id, s.type, s.status, s.fixed_fallback, s.controls, s.content_version,
           CASE WHEN s.type IN ('interactive','animation') THEN COALESCE((SELECT x.version FROM artifact_events x
             WHERE x.chart_id=s.id AND x.presentation_session_id=a.id AND x.kind='controls_set' ORDER BY x.version DESC LIMIT 1),0)
           ELSE 0 END AS controls_version FROM static_artifacts s
         JOIN learning_sessions a ON a.project_id=s.project_id AND a.account_id=$3 AND a.status='active'
         WHERE s.id=$1 AND s.project_id=$2 AND (s.session_id=a.id OR EXISTS (
           SELECT 1 FROM tutor_artifact_reuses r JOIN tutor_entries e ON e.id=r.entry_id
           WHERE e.session_id=a.id AND (r.static_id=s.id OR r.block_id=s.block_id)))
           AND s.retired_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM artifact_events x WHERE x.chart_id=s.id AND x.kind IN ('report','browser_failure'))
           AND NOT EXISTS (SELECT 1 FROM tutor_blocks b WHERE b.id=s.block_id AND (
             b.type='predict' AND NOT EXISTS (SELECT 1 FROM artifact_events c WHERE c.artifact_id=b.id AND c.kind='prediction_chosen' AND c.presentation_session_id=a.id)
             OR b.type='steps' AND s.step_index IS DISTINCT FROM COALESCE((SELECT (x.value->>'step')::int-1
               FROM artifact_events x WHERE x.artifact_id=b.id AND x.kind='step_reached' AND x.presentation_session_id=a.id ORDER BY x.version DESC LIMIT 1), 0)))
         FOR UPDATE OF s`, [artifactId, projectId, accountId]);
      const row = chart.rows[0];
      if (!row) return { kind: 'not_found' };
      const lab = row.type === 'interactive' || row.type === 'animation';
      if (row.status !== 'ready' || row.fixed_fallback) return { kind: 'invalid_request', message: 'Controls are not available.' };
      if (lab) {
        if (!validLabState(input.values)) return { kind: 'invalid_request', message: 'Invalid simulation control values.' };
        // runCommand holds the project lock. Only a choice (not an opening) advances this session's basis.
        if (!input.sessionId || input.expectedVersion === undefined) return { kind: 'invalid_request', message: 'Missing laboratory session or version.' };
        if (input.sessionId !== row.session_id || input.expectedVersion !== row.controls_version) {
          return { kind: 'conflict', conflictType: 'lab_changed', factId: artifactId, message: 'La sessione o le scelte sono cambiate.' };
        }
      } else {
        if (input.sessionId || input.expectedVersion !== undefined) return { kind: 'invalid_request', message: 'This is not a laboratory.' };
        if (row.type !== 'interactive_chart' || !row.controls) return { kind: 'invalid_request', message: 'Only a published interactive chart records control values.' };
        const problem = controlValuesProblem(row.controls, input.values);
        if (problem) return { kind: 'invalid_request', message: problem };
      }
      sessionId = row.session_id;
      event = { column: 'chart_id', kind: 'controls_set', value: { values: input.values }, contentVersion: row.content_version };
    } else {
      const block = await scope.client.query<{ session_id: string; type: string; steps: number | null; options: number | null; chosen: number | null; chosen_version: number | null }>(
        `SELECT a.id AS session_id, b.type, jsonb_array_length(b.content->'steps') AS steps, jsonb_array_length(b.content->'options') AS options,
                (e.value->>'choice')::int AS chosen, e.version AS chosen_version
         FROM tutor_blocks b JOIN learning_sessions a ON a.project_id=b.project_id AND a.account_id=$3 AND a.status='active'
         LEFT JOIN artifact_events e ON e.artifact_id=b.id AND e.kind='prediction_chosen' AND e.presentation_session_id=a.id
         WHERE b.id=$1 AND b.project_id=$2 AND (b.session_id=a.id OR EXISTS (
           SELECT 1 FROM tutor_artifact_reuses r JOIN tutor_entries e ON e.id=r.entry_id WHERE e.session_id=a.id AND r.block_id=b.id))
           AND NOT EXISTS (SELECT 1 FROM artifact_events x WHERE x.artifact_id=b.id AND x.kind='report') FOR UPDATE OF b`, [artifactId, projectId, accountId]);
      const row = block.rows[0];
      if (!row) return { kind: 'not_found' };
      sessionId = row.session_id;
      if (input.choice !== undefined) {
        if (row.type !== 'predict' || row.options === null) return { kind: 'invalid_request', message: 'Only a prediction records a choice.' };
        if (input.choice > row.options) return { kind: 'invalid_request', message: `The prediction has ${row.options} options.` };
        if (row.chosen !== null && row.chosen !== input.choice) return { kind: 'conflict', conflictType: 'prediction_locked', factId: artifactId, message: 'The prediction was already chosen and cannot be changed.' };
        event = row.chosen === null ? { column: 'artifact_id', kind: 'prediction_chosen', value: { choice: input.choice }, contentVersion: ARTIFACT_CONTENT_VERSION } : { existing: row.chosen_version! };
      } else {
        if (row.type !== 'steps' || row.steps === null) return { kind: 'invalid_request', message: 'Only step blocks record a reached step.' };
        if (input.step > row.steps) return { kind: 'invalid_request', message: `The block has ${row.steps} steps.` };
        event = { column: 'artifact_id', kind: 'step_reached', value: { step: input.step }, contentVersion: ARTIFACT_CONTENT_VERSION };
      }
    }
    let version: number;
    if ('existing' in event) version = event.existing;
    else {
      const recorded = await scope.client.query<{ version: number }>(
        `INSERT INTO artifact_events (id, ${event.column}, project_id, version, kind, value, created_at, presentation_session_id, content_version)
         SELECT $1, $2, $3, COALESCE(max(version),0)+1, $6::text, $4::jsonb, $5, $7, $8 FROM artifact_events WHERE ${event.column}=$2 RETURNING version`,
        [randomUUID(), artifactId, projectId, JSON.stringify(event.value), now, event.kind, sessionId, event.contentVersion]);
      version = recorded.rows[0]!.version;
    }
    // Every recording leaves an event of the session, so a targeted erasure also reaches the command receipt.
    const refs = { projectId, sessionId, artifactId };
    const appended = await appendProjectEvent(scope.client, { projectId, sessionId, type: 'conversation_updated', now, causedBy: commandId, refs,
      data: await readConversation(scope.client, projectId, sessionId) });
    // Moving through steps, setting a chart's controls or choosing a prediction is a didactic interaction; repeating a locked choice is not.
    if (!('existing' in event)) {
      // I23: the study activity is the learner's: the account's time (its test clock), the interaction's instants the instance's.
      await recordStudyActivity(scope.client, { projectId, sessionId, commandId, kind: 'artifact_interaction', targetIds: await sessionTargetIds(scope.client, projectId, sessionId), refs: { artifactId }, now: await accountNow(scope.client, accountId, now) });
    }
    const done = input.values !== undefined ? { values: input.values } : input.choice !== undefined ? { choice: input.choice } : { step: input.step };
    const receipt = { status: 'completed', commandId, projectId, refs, seq: appended.seq, completedAt: now.toISOString(), ...done, version };
    await storeCommand(scope, receipt, appended.seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
  });
}
