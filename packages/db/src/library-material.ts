import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { ChartControlSchema, CodingPlanSchema, codingPlanProblem, type CodingPlan } from '@mentat/contract';
import { isProjectArchived } from './object-lifecycle';
import { ARTIFACT_CONTENT_VERSION } from './tutor-artifact-reuse';

type VisualType = 'diagram' | 'chart' | 'interactive_chart' | 'interactive' | 'animation';
type NestedVisualType = 'diagram' | 'chart' | 'interactive_chart';
/** A checked visual as published: source, rendering and typed controls exactly as stored, without identity, state or history. */
type LibraryVisual<T extends VisualType = VisualType> = {
  readonly type: T; readonly summary: string; readonly source: string; readonly svg: string;
  readonly controls: readonly unknown[] | null; readonly sampledStates: number | null;
};

/**
 * The self-contained content of a library item: what a Tutor artifact shows, never who made it, where, or what the learner did with it.
 * No identifier of the source project, session, message, artifact or work; no citations, attachments, data sources, events or workspaces.
 */
export type LibraryMaterial =
  | LibraryVisual
  | { readonly type: 'steps'; readonly summary: string; readonly steps: readonly { readonly text: string; readonly visuals: readonly LibraryVisual<NestedVisualType>[] }[] }
  | { readonly type: 'compare'; readonly summary: string; readonly alternatives: readonly string[]; readonly criteria: readonly string[]; readonly cells: readonly (readonly string[])[] }
  | { readonly type: 'predict'; readonly summary: string; readonly question: string; readonly options: readonly string[]; readonly reveal: { readonly text: string; readonly visuals: readonly LibraryVisual<NestedVisualType>[] } }
  | { readonly type: 'coding'; readonly summary: string; readonly plan: CodingPlan };

type VisualRow = {
  type: VisualType; fixed_fallback: boolean; source: string | null; svg: string | null; semantic_summary: string | null;
  controls: unknown[] | null; sampled_states: number | null; step_index: number | null; reveal_index: number | null; portable: boolean;
};

// A visual is portable when it is an original checked and published by the generator, still current, never reported or failed in a
// browser, and depends on nothing outside its own content: no downloaded data, no repository or attachment citation.
const PORTABLE_VISUAL = `s.status = 'ready' AND s.retired_at IS NULL AND s.copied_from_hash IS NULL AND s.work_id IS NOT NULL
  AND s.data_source IS NULL AND s.citations = '[]'::jsonb AND s.repository_refresh IS NULL AND s.replaces_artifact_id IS NULL
  AND s.source IS NOT NULL AND s.svg IS NOT NULL AND s.semantic_summary IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM artifact_events x WHERE x.chart_id = s.id AND x.kind IN ('report', 'browser_failure'))`;
const VISUAL_COLUMNS = `s.type, s.fixed_fallback, s.source, s.svg, s.semantic_summary, s.controls, s.sampled_states, s.step_index, s.reveal_index,
  (${PORTABLE_VISUAL}) AS portable`;
const NESTED_TYPES: readonly string[] = ['diagram', 'chart', 'interactive_chart'];

const filled = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const texts = (value: unknown, min: number): value is string[] => Array.isArray(value) && value.length >= min && value.every(filled);
const onlyKeys = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key));

function visual(row: VisualRow): LibraryVisual | null {
  if (!row.portable || !filled(row.source) || !filled(row.svg) || !filled(row.semantic_summary)) return null;
  // The published content of a fixed fallback is the fixed chart: it is copied as that chart.
  const type = row.fixed_fallback ? 'chart' : row.type;
  if (type !== 'interactive_chart') return { type, summary: row.semantic_summary, source: row.source, svg: row.svg,
    controls: null, sampledStates: null };
  if (!Array.isArray(row.controls) || !row.controls.length || !row.controls.every((control) => Value.Check(ChartControlSchema, control))) return null;
  return { type, summary: row.semantic_summary, source: row.source, svg: row.svg,
    controls: row.controls, sampledStates: row.sampled_states };
}

function nested(rows: readonly VisualRow[]): LibraryVisual<NestedVisualType>[] | null {
  const visuals = rows.map(visual);
  return visuals.every((item): item is LibraryVisual<NestedVisualType> => !!item && NESTED_TYPES.includes(item.type)) ? visuals : null;
}

/**
 * The material of an artifact the learner wants to save, read from their own active project, or null when it is not portable:
 * another owner, an archived or deleted project, an artifact still in generation, failed, retired, reported or failed in a browser,
 * a version that is no longer current, downloaded data, cited sources, a prediction whose result the learner has not revealed,
 * a copy made from the library, or content of an unsupported shape. A coding exercise gives its published plan, never a workspace.
 */
export async function loadLibraryMaterial(db: Pool | PoolClient, input: { projectId: string; accountId: string; artifactId: string; artifactVersion: number }): Promise<LibraryMaterial | null> {
  const owner = await db.query(
    `SELECT 1 FROM projects p JOIN accounts a ON a.id = p.account_id
     WHERE p.id = $1 AND p.account_id = $2 AND p.status = 'ready' AND a.deactivated_at IS NULL`, [input.projectId, input.accountId]);
  if (owner.rowCount !== 1 || await isProjectArchived(db, input.projectId)) return null;

  const single = await db.query<VisualRow & { content_version: number }>(
    `SELECT ${VISUAL_COLUMNS}, s.content_version FROM static_artifacts s WHERE s.id = $1 AND s.project_id = $2 AND s.block_id IS NULL`,
    [input.artifactId, input.projectId]);
  if (single.rows[0]) return single.rows[0].content_version === input.artifactVersion ? visual(single.rows[0]) : null;

  const block = (await db.query<{ type: string; content: unknown; semantic_summary: string; revealed: boolean }>(
    `SELECT b.type, b.content, b.semantic_summary,
            EXISTS (SELECT 1 FROM artifact_events x WHERE x.artifact_id = b.id AND x.kind = 'prediction_chosen') AS revealed
     FROM tutor_blocks b
     WHERE b.id = $1 AND b.project_id = $2 AND b.copied_from_hash IS NULL
       AND NOT EXISTS (SELECT 1 FROM artifact_events x WHERE x.artifact_id = b.id AND x.kind IN ('report', 'browser_failure'))`,
    [input.artifactId, input.projectId])).rows[0];
  if (!block || input.artifactVersion !== ARTIFACT_CONTENT_VERSION || !filled(block.semantic_summary)) return null;
  const rows = (await db.query<VisualRow>(
    `SELECT ${VISUAL_COLUMNS} FROM static_artifacts s WHERE s.block_id = $1 AND s.project_id = $2 ORDER BY s.step_index, s.reveal_index, s.id`,
    [input.artifactId, input.projectId])).rows;
  const summary = block.semantic_summary;
  const content = block.content;

  if (block.type === 'coding') {
    return rows.length === 0 && Value.Check(CodingPlanSchema, content) && codingPlanProblem(content) === undefined
      ? { type: 'coding', summary, plan: content } : null;
  }
  if (block.type === 'compare') {
    if (rows.length || !onlyKeys(content, ['alternatives', 'criteria', 'cells'])) return null;
    const { alternatives, criteria, cells } = content;
    return texts(alternatives, 2) && texts(criteria, 1) && Array.isArray(cells) && cells.length === criteria.length
      && cells.every((row) => texts(row, 1) && row.length === alternatives.length)
      ? { type: 'compare', summary, alternatives, criteria, cells: cells as string[][] } : null;
  }
  if (block.type === 'predict') {
    if (!block.revealed || !onlyKeys(content, ['question', 'options', 'reveal'])) return null;
    const { question, options, reveal } = content;
    const visuals = rows.every((row) => row.step_index === null) ? nested(rows) : null;
    return filled(question) && texts(options, 2) && onlyKeys(reveal, ['text']) && filled(reveal.text) && visuals
      ? { type: 'predict', summary, question, options, reveal: { text: reveal.text, visuals } } : null;
  }
  if (block.type === 'steps') {
    // A step with citations quotes the source project's repository: such a block is not portable.
    if (!onlyKeys(content, ['steps']) || !Array.isArray(content.steps) || content.steps.length === 0) return null;
    const steps = content.steps as unknown[];
    if (!steps.every((step) => onlyKeys(step, ['text']) && filled(step.text))) return null;
    if (rows.some((row) => row.step_index === null || row.step_index >= steps.length)) return null;
    const visuals = steps.map((_, index) => nested(rows.filter((row) => row.step_index === index)));
    return visuals.every((item) => item !== null)
      ? { type: 'steps', summary, steps: steps.map((step, index) => ({ text: (step as { text: string }).text, visuals: visuals[index]! })) } : null;
  }
  return null;
}

async function insertVisual(client: PoolClient, target: { id: string; entryId: string; sessionId: string; projectId: string; fingerprint: string; blockId: string | null; stepIndex: number | null; revealIndex: number | null }, item: LibraryVisual): Promise<void> {
  // The goal of the original request is conversation text of the source project: the copy states its safe summary instead.
  await client.query(
    `INSERT INTO static_artifacts (id, work_id, entry_id, session_id, project_id, type, goal, status, source, svg, semantic_summary, controls,
       sampled_states, block_id, step_index, reveal_index, copied_from_hash)
     VALUES ($1, NULL, $2, $3, $4, $5, $6, 'ready', $7, $8, $6, $9::jsonb, $10, $11, $12, $13, $14)`,
    [target.id, target.entryId, target.sessionId, target.projectId, item.type, item.summary, item.source, item.svg,
      item.controls === null ? null : JSON.stringify(item.controls), item.sampledStates, target.blockId, target.stepIndex, target.revealIndex, target.fingerprint]);
}

/**
 * Publishes the material as a new, independent artifact of the Tutor message `entryId` in the learner's project: new identities,
 * content version 1, no events, no work item, no generator call. Nested visuals are copied with their block in their stable order.
 * The caller has read the material with `loadLibraryMaterial`, verified its version and fingerprint under its locks and checked the
 * target. Throws when the message is not of this session, project and account, or the project is archived.
 */
export async function copyLibraryMaterial(client: PoolClient, input: { projectId: string; accountId: string; entryId: string; sessionId: string; seq: number; now: Date; material: LibraryMaterial; fingerprint: string }): Promise<string> {
  if (!/^[0-9a-f]{64}$/.test(input.fingerprint)) throw new Error('The library fingerprint is not a SHA-256 hex digest.');
  const target = await client.query(
    `SELECT 1 FROM tutor_entries e JOIN learning_sessions s ON s.id = e.session_id JOIN projects p ON p.id = e.project_id JOIN accounts a ON a.id = p.account_id
     WHERE e.id = $1 AND e.session_id = $2 AND e.project_id = $3 AND s.project_id = $3 AND p.account_id = $4 AND p.status = 'ready' AND a.deactivated_at IS NULL`,
    [input.entryId, input.sessionId, input.projectId, input.accountId]);
  if (target.rowCount !== 1 || await isProjectArchived(client, input.projectId)) throw new Error('The library copy has no message of this project to belong to.');
  const id = randomUUID();
  const { material } = input;
  const scope = { entryId: input.entryId, sessionId: input.sessionId, projectId: input.projectId, fingerprint: input.fingerprint };
  if (material.type !== 'steps' && material.type !== 'compare' && material.type !== 'predict' && material.type !== 'coding') {
    await insertVisual(client, { ...scope, id, blockId: null, stepIndex: null, revealIndex: 0 }, material);
    return id;
  }
  const content = material.type === 'coding' ? material.plan
    : material.type === 'compare' ? { alternatives: material.alternatives, criteria: material.criteria, cells: material.cells }
      : material.type === 'predict' ? { question: material.question, options: material.options, reveal: { text: material.reveal.text } }
        : { steps: material.steps.map((step) => ({ text: step.text })) };
  await client.query(
    'INSERT INTO tutor_blocks (id, entry_id, session_id, project_id, type, content, semantic_summary, copied_from_hash) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)',
    [id, input.entryId, input.sessionId, input.projectId, material.type, JSON.stringify(content), material.summary, input.fingerprint]);
  const groups = material.type === 'steps' ? material.steps.map((step, index) => ({ stepIndex: index as number | null, visuals: step.visuals }))
    : material.type === 'predict' ? [{ stepIndex: null, visuals: material.reveal.visuals }] : [];
  for (const group of groups) {
    for (const [position, item] of group.visuals.entries()) {
      await insertVisual(client, { ...scope, id: randomUUID(), blockId: id, stepIndex: group.stepIndex, revealIndex: position }, item);
    }
  }
  return id;
}
