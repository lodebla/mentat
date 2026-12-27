import type { Pool, PoolClient } from 'pg';
import {
  artifactValidity, codeReferenceValidities, evaluationFailureKind, summariseCalls,
  type ArtifactValidity, type CodeReference, type CodeReferenceValidity, type CostTotals, type EvaluationFailureKind, type RecordedCall, type ReferenceChange,
} from '@mentat/engine';
import type { OperationsLatency } from '@mentat/contract';
import { readProjectCalls } from './session-costs';
import { readLatencies } from './tester-operations';

/** Every list of the dashboard holds the most recent cases only, most recent first. */
export const DASHBOARD_LIST_LIMIT = 100;
/** The waits read the most recent observations per phase, the costs the most recent calls per project. Declared in `limits`, with whether they were reached. */
export const DASHBOARD_SAMPLE_LIMIT = 1_000;

export interface PersonalDashboard {
  /** The projects read: all of the owner's, or the one asked for; an archived project is read only, nothing can be retried in it. */
  readonly projects: readonly { readonly projectId: string; readonly topic: string; readonly archived: boolean }[];
  /** Test accounts read their own dashboard, but their data never enters the real sample of §17. */
  readonly realSample: boolean;
  /**
   * The caps of the reading, always on the most recent cases, and whether each was reached: a list leaves older cases out, a phase older observations, the
   * costs older calls (then partial). The counts have no cap.
   */
  readonly limits: {
    readonly listEntries: number; readonly samplesPerPhase: number; readonly callsPerProject: number;
    readonly reached: {
      readonly unresolvedErrors: boolean; readonly suspendedContents: boolean; readonly artifacts: boolean; readonly codeReferences: boolean; readonly calls: boolean;
      readonly phases: Readonly<Record<OperationsLatency['phase'], boolean>>;
    };
  };
  /** Signals to improve the path, never a penalty: nothing here enters an evidence, a measure or a selection. */
  readonly experience: {
    /** Self-assessments recorded, and those the learner chose not to give («Non lo so» answers are never asked for one). */
    readonly perceivedDifficulty: { readonly easy: number; readonly effortful: number; readonly very_hard: number; readonly skipped: number; readonly sampleSize: number };
    /** Tutor answers stopped by the learner. */
    readonly interruptions: number;
    /** Requests to go on to the next node. */
    readonly continueRequests: number;
    /** «Riformula» choices and reports of a generated artifact or of a Tutor block. */
    readonly feedback: { readonly rephrase: number; readonly reports: number };
  };
  /** The Reviewer's verdicts (not the closed scorer's nor «Non lo so»), contestations, Reviewer errors and technical failures apart: never a `fail`. */
  readonly reviewer: {
    readonly outcomes: { readonly pass: number; readonly partial: number; readonly fail: number };
    readonly contested: number;
    readonly reviewerErrors: number;
    readonly technicalFailures: number;
  };
  readonly reliability: {
    /** Answers whose evaluation ended without a verdict and was not evaluated since, with the node of the roadmap in force in words and by id (`null` when no longer in it). */
    readonly unresolvedErrors: readonly ({ readonly projectId: string; readonly exerciseId: string; readonly kind: EvaluationFailureKind } & NodeReference)[];
    /** Exercises out of the pool whose replacement is not ready: `pending`, `failed` (or held), or `none` when none was queued. */
    readonly suspendedContents: readonly { readonly projectId: string; readonly itemId: string; readonly reason: string; readonly retiredAt: string; readonly replacement: 'pending' | 'failed' | 'none'; readonly node: string | null }[];
    /**
     * Generated diagrams and charts, and the Tutor blocks the learner reported or the browser could not show, with the summary the learner sees (`null` while
     * none is ready); never the Tutor's request, a tool argument of its reserved trace.
     */
    readonly artifacts: readonly ({ readonly projectId: string; readonly artifactId: string; readonly type: string; readonly validity: ArtifactValidity; readonly summary: string | null } & NodeReference)[];
    readonly codeReferences: readonly { readonly projectId: string; readonly reference: string; readonly validity: CodeReferenceValidity }[];
  };
  readonly performance: { readonly latencies: readonly OperationsLatency[]; readonly costs: CostTotals };
}

export type PersonalDashboardOutcome = { kind: 'ok'; view: PersonalDashboard } | { kind: 'not_found' };

/** The node of the roadmap in force a case belongs to: its title, and its id so the page can open it; both `null` when the roadmap no longer has it. */
export interface NodeReference { readonly node: string | null; readonly nodeId: string | null }

const count = (value: string | number | null | undefined): number => Number(value ?? 0);

/** A list read with one case more than it shows: the extra one says the cap was reached. */
function capped<T>(rows: readonly T[]): { entries: T[]; reached: boolean } {
  return { entries: rows.slice(0, DASHBOARD_LIST_LIMIT), reached: rows.length > DASHBOARD_LIST_LIMIT };
}

/** The roadmap in force of every project read: its proposal, for the node titles and the references to the code. */
type Roadmaps = ReadonlyMap<string, { readonly proposal: unknown; readonly changeReport: unknown }>;

/** The node a target or a concept of the roadmap in force belongs to; `null` when the roadmap no longer has it. */
function nodeOf(roadmaps: Roadmaps, projectId: string, ids: { targetId?: string; conceptId?: string }): NodeReference {
  const proposal = roadmaps.get(projectId)?.proposal;
  if (!isObject(proposal)) return { node: null, nodeId: null };
  const target = ids.targetId === undefined || !Array.isArray(proposal.targets) ? undefined
    : proposal.targets.find((entry: unknown) => isObject(entry) && entry.id === ids.targetId) as Record<string, unknown> | undefined;
  const conceptId = ids.conceptId ?? (typeof target?.conceptId === 'string' ? target.conceptId : undefined);
  const concept = conceptId === undefined || !Array.isArray(proposal.concepts) ? undefined
    : proposal.concepts.find((entry: unknown) => isObject(entry) && entry.id === conceptId) as Record<string, unknown> | undefined;
  return typeof concept?.title === 'string' && typeof concept.id === 'string' ? { node: concept.title, nodeId: concept.id } : { node: null, nodeId: null };
}

/**
 * The learner's own dashboard (I11, §17.2-17.3): Esperienza, Reviewer, Affidabilità, Prestazioni e costi, from the facts the owning areas recorded, in one
 * REPEATABLE READ snapshot. Only the account's projects, all of them or the one asked for (`not_found` when it is not the account's); no Elo, no prediction,
 * no technical trace and no text of the learner or of a provider. Reading it records nothing.
 */
export async function readPersonalDashboard(pool: Pool, input: { accountId: string; projectId?: string }): Promise<PersonalDashboardOutcome> {
  const client = await pool.connect();
  try {
    await client.query('ROLLBACK');
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    return await readInSnapshot(client, input);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

async function readInSnapshot(client: PoolClient, input: { accountId: string; projectId?: string }): Promise<PersonalDashboardOutcome> {
  const account = await client.query<{ is_test: boolean }>('SELECT is_test FROM accounts WHERE id = $1', [input.accountId]);
  if (!account.rows[0]) return { kind: 'not_found' };
  const projects = await client.query<{ id: string; topic: string; archived: boolean }>(
    `SELECT p.id, p.topic, COALESCE((SELECT l.transition FROM object_lifecycle_events l
       WHERE l.project_id = p.id AND l.object_type = 'project' AND l.object_id = p.id::text ORDER BY l.transition_order DESC LIMIT 1), 'restored') = 'archived' AS archived
     FROM projects p WHERE p.account_id = $1 AND ($2::uuid IS NULL OR p.id = $2::uuid) ORDER BY p.created_at DESC, p.id`, [input.accountId, input.projectId ?? null]);
  if (input.projectId !== undefined && projects.rowCount === 0) return { kind: 'not_found' };
  const ids = projects.rows.map((row) => row.id);
  // One call more than the cap per project says the costs are partial.
  const calls: RecordedCall[] = [];
  let callsReached = false;
  for (const projectId of ids) {
    const own = await readProjectCalls(client, projectId, DASHBOARD_SAMPLE_LIMIT + 1);
    callsReached ||= own.length > DASHBOARD_SAMPLE_LIMIT;
    calls.push(...own.slice(0, DASHBOARD_SAMPLE_LIMIT));
  }
  const roadmaps = await readRoadmaps(client, ids);
  const failures = await readEvaluationFailures(client, ids, roadmaps);
  const suspended = await readSuspendedContents(client, ids, roadmaps);
  const artifacts = await readArtifacts(client, ids, roadmaps);
  const references = readCodeReferences(ids, roadmaps);
  const latencies = await readLatencies(client, ids, DASHBOARD_SAMPLE_LIMIT);
  return {
    kind: 'ok',
    view: {
      projects: projects.rows.map((row) => ({ projectId: row.id, topic: row.topic, archived: row.archived })),
      realSample: !account.rows[0].is_test,
      limits: {
        listEntries: DASHBOARD_LIST_LIMIT, samplesPerPhase: DASHBOARD_SAMPLE_LIMIT, callsPerProject: DASHBOARD_SAMPLE_LIMIT,
        reached: {
          unresolvedErrors: failures.unresolved.reached, suspendedContents: suspended.reached, artifacts: artifacts.reached, codeReferences: references.reached,
          calls: callsReached, phases: latencies.reached,
        },
      },
      experience: await readExperience(client, ids),
      reviewer: { ...await readVerdicts(client, ids), ...failures.counts },
      reliability: {
        unresolvedErrors: failures.unresolved.entries,
        suspendedContents: suspended.entries,
        artifacts: artifacts.entries,
        codeReferences: references.entries,
      },
      performance: { latencies: latencies.latencies, costs: summariseCalls(calls) },
    },
  };
}

async function readRoadmaps(client: PoolClient, ids: readonly string[]): Promise<Roadmaps> {
  const rows = await client.query<{ project_id: string; proposal: unknown; change_report: unknown }>(
    `SELECT r.project_id, r.proposal, snapshot.change_report FROM project_roadmaps r
     LEFT JOIN repository_sources source ON source.project_id = r.project_id LEFT JOIN repository_snapshots snapshot ON snapshot.id = source.current_snapshot_id
     WHERE r.project_id = ANY($1::uuid[]) AND r.status = 'approved'`, [ids]);
  return new Map(rows.rows.map((row) => [row.project_id, { proposal: row.proposal, changeReport: row.change_report }]));
}

async function readExperience(client: PoolClient, ids: readonly string[]): Promise<PersonalDashboard['experience']> {
  // A «Non lo so» answer is never asked for a self-assessment: it is neither recorded nor skipped by choice.
  const difficulty = await client.query<{ choice: string | null; status: string; n: string }>(
    `SELECT perceived_difficulty AS choice, difficulty_status AS status, count(*) AS n FROM exercise_administrations
     WHERE project_id = ANY($1::uuid[]) AND difficulty_status <> 'pending' AND difficulty_skip_reason IS DISTINCT FROM 'dont_know' GROUP BY 1, 2`, [ids]);
  const chosen = (choice: string) => difficulty.rows.filter((row) => row.status === 'recorded' && row.choice === choice).reduce((sum, row) => sum + count(row.n), 0);
  const recorded = difficulty.rows.filter((row) => row.status === 'recorded').reduce((sum, row) => sum + count(row.n), 0);
  const signals = await client.query<{ interruptions: string; continue_requests: string; rephrase: string; reports: string }>(
    `SELECT (SELECT count(*) FROM tutor_turns WHERE project_id = ANY($1::uuid[]) AND stopped_by_learner) AS interruptions,
            (SELECT count(*) FROM project_events WHERE project_id = ANY($1::uuid[]) AND event_type = 'next_node_requested') AS continue_requests,
            (SELECT count(*) FROM tutor_study_entries WHERE project_id = ANY($1::uuid[]) AND rephrase_choice IS NOT NULL) AS rephrase,
            (SELECT count(*) FROM artifact_events WHERE project_id = ANY($1::uuid[]) AND kind = 'report') AS reports`, [ids]);
  const row = signals.rows[0];
  return {
    perceivedDifficulty: {
      easy: chosen('easy'), effortful: chosen('effortful'), very_hard: chosen('very_hard'),
      skipped: difficulty.rows.filter((entry) => entry.status === 'skipped').reduce((sum, entry) => sum + count(entry.n), 0), sampleSize: recorded,
    },
    interruptions: count(row?.interruptions), continueRequests: count(row?.continue_requests),
    feedback: { rephrase: count(row?.rephrase), reports: count(row?.reports) },
  };
}

/** Only the Reviewer's verdicts: the closed scorer's outcomes and the deterministic `fail` of «Non lo so» are not the Reviewer's. */
async function readVerdicts(client: PoolClient, ids: readonly string[]): Promise<Pick<PersonalDashboard['reviewer'], 'outcomes' | 'contested'>> {
  const outcomes = await client.query<{ outcome: string; n: string }>(
    `SELECT e.outcome, count(*) AS n FROM exercise_administrations x JOIN exercise_evidences e ON e.exercise_id = x.id
     WHERE x.project_id = ANY($1::uuid[]) AND e.reviewer_version IS NOT NULL GROUP BY e.outcome`, [ids]);
  const of = (outcome: string) => count(outcomes.rows.find((row) => row.outcome === outcome)?.n);
  const contested = await client.query<{ n: string }>('SELECT count(*) AS n FROM evidence_contestations WHERE project_id = ANY($1::uuid[])', [ids]);
  return { outcomes: { pass: of('pass'), partial: of('partial'), fail: of('fail') }, contested: count(contested.rows[0]?.n) };
}

/** The invocation that ended the cycle `r`: the last one, rejections included. */
const LAST_INVOCATION = `LEFT JOIN LATERAL (SELECT COALESCE(a.attempt_class, a.status) AS attempt_class, a.cause, a.validation FROM provider_attempts a
  WHERE a.evaluation_run_id = r.id ORDER BY a.attempt_number DESC LIMIT 1) last ON true`;
type EndingRow = { failure_reason: string | null; attempt_class: string | null; cause: string | null; validation: string | null; ended: boolean };
const kindOf = (row: EndingRow): EvaluationFailureKind =>
  evaluationFailureKind(row.ended ? { attemptClass: row.attempt_class, cause: row.cause, validation: row.validation } : null, row.failure_reason);

/**
 * Every evaluation cycle closed in error, told apart by the invocation that ended it and by the reason of the closure (`invalid_item` is the content's,
 * counted in neither): counted in SQL, without a cap. The answers still in error are read apart, each of the kind of its latest cycle, with its node.
 */
async function readEvaluationFailures(client: PoolClient, ids: readonly string[], roadmaps: Roadmaps): Promise<{
  counts: Pick<PersonalDashboard['reviewer'], 'reviewerErrors' | 'technicalFailures'>; unresolved: { entries: PersonalDashboard['reliability']['unresolvedErrors'][number][]; reached: boolean };
}> {
  const cycles = await client.query<EndingRow & { n: string }>(
    `SELECT r.failure_reason, last.attempt_class, last.cause, last.validation, last.attempt_class IS NOT NULL AS ended, count(*) AS n
     FROM exercise_administrations x JOIN exercise_evaluation_runs r ON r.exercise_id = x.id ${LAST_INVOCATION}
     WHERE x.project_id = ANY($1::uuid[]) AND r.status = 'error'
     GROUP BY 1, 2, 3, 4, 5`, [ids]);
  let reviewerErrors = 0;
  let technicalFailures = 0;
  for (const row of cycles.rows) {
    const kind = kindOf(row);
    if (kind === 'reviewer_error') reviewerErrors += count(row.n); else if (kind === 'technical') technicalFailures += count(row.n);
  }
  const open = await client.query<EndingRow & { project_id: string; exercise_id: string; target_id: string }>(
    `SELECT x.project_id, x.id AS exercise_id, x.target_id, r.failure_reason, last.attempt_class, last.cause, last.validation, last.attempt_class IS NOT NULL AS ended
     FROM exercise_administrations x
     JOIN LATERAL (SELECT r.id, r.failure_reason, r.closed_at, r.cycle_number FROM exercise_evaluation_runs r WHERE r.exercise_id = x.id AND r.status = 'error'
       ORDER BY r.cycle_number DESC LIMIT 1) r ON true
     ${LAST_INVOCATION}
     WHERE x.project_id = ANY($1::uuid[]) AND x.evaluation_status = 'error'
     ORDER BY r.closed_at DESC NULLS LAST, r.cycle_number DESC, x.id LIMIT $2`, [ids, DASHBOARD_LIST_LIMIT + 1]);
  const unresolved = capped(open.rows);
  return {
    counts: { reviewerErrors, technicalFailures },
    unresolved: {
      entries: unresolved.entries.map((row) => ({ projectId: row.project_id, exerciseId: row.exercise_id, kind: kindOf(row), ...nodeOf(roadmaps, row.project_id, { targetId: row.target_id }) })),
      reached: unresolved.reached,
    },
  };
}

/** A retired exercise stays a suspended content until one of its replacements is admitted to the pool (E14, E16, E18). */
async function readSuspendedContents(client: PoolClient, ids: readonly string[], roadmaps: Roadmaps): Promise<{ entries: PersonalDashboard['reliability']['suspendedContents'][number][]; reached: boolean }> {
  const rows = await client.query<{ project_id: string; item_id: string; reason: string; target_id: string; retired_at: Date; pending: boolean; failed: boolean }>(
    `SELECT r.project_id, r.item_id, r.reason, r.target_id, r.retired_at,
            COALESCE(bool_or(p.status = 'pending'), false) AS pending, COALESCE(bool_or(p.status IN ('failed', 'hold')), false) AS failed
     FROM exercise_item_retirements r
     LEFT JOIN exercise_preparations p ON p.project_id = r.project_id AND p.replaces_item_id = r.item_id
     WHERE r.project_id = ANY($1::uuid[])
     GROUP BY r.project_id, r.item_id, r.reason, r.target_id, r.retired_at
     HAVING NOT COALESCE(bool_or(p.status = 'admitted'), false)
     ORDER BY r.retired_at DESC, r.item_id LIMIT $2`, [ids, DASHBOARD_LIST_LIMIT + 1]);
  const suspended = capped(rows.rows);
  return {
    entries: suspended.entries.map((row) => ({
      projectId: row.project_id, itemId: row.item_id, reason: row.reason, retiredAt: row.retired_at.toISOString(),
      replacement: row.pending ? 'pending' : row.failed ? 'failed' : 'none', node: nodeOf(roadmaps, row.project_id, { targetId: row.target_id }).node,
    })),
    reached: suspended.reached,
  };
}

/**
 * The generated diagrams and charts, and the Tutor blocks (`steps`, `compare`) whose latest outcome is a report or a failure to show them: the same cases the
 * reports of Esperienza count. Each with the summary the conversation shows, never the Tutor's request. Most recent first in the conversation.
 */
async function readArtifacts(client: PoolClient, ids: readonly string[], roadmaps: Roadmaps): Promise<{ entries: PersonalDashboard['reliability']['artifacts'][number][]; reached: boolean }> {
  const rows = await client.query<{ project_id: string; id: string; type: string; status: string; retired: boolean; outcome: string | null; summary: string | null; node_id: string }>(
    `SELECT * FROM (
       SELECT s.project_id, s.id, s.type, s.status, s.retired_at IS NOT NULL AS retired, o.kind AS outcome, s.semantic_summary AS summary, l.node_id, e.seq
       FROM static_artifacts s JOIN tutor_entries e ON e.id = s.entry_id JOIN learning_sessions l ON l.id = s.session_id
       LEFT JOIN LATERAL (SELECT v.kind FROM artifact_events v WHERE v.chart_id = s.id AND v.kind IN ('report', 'browser_failure') ORDER BY v.version DESC LIMIT 1) o ON true
       WHERE s.project_id = ANY($1::uuid[])
       UNION ALL
       SELECT * FROM (SELECT DISTINCT ON (b.id) b.project_id, b.id, b.type, 'ready' AS status, false AS retired, v.kind AS outcome, b.semantic_summary AS summary, l.node_id, e.seq
         FROM artifact_events v JOIN tutor_blocks b ON b.id = v.artifact_id JOIN tutor_entries e ON e.id = b.entry_id JOIN learning_sessions l ON l.id = b.session_id
         WHERE v.project_id = ANY($1::uuid[]) AND v.kind IN ('report', 'browser_failure')
         ORDER BY b.id, v.version DESC) blocks) cases
     ORDER BY seq DESC, id DESC LIMIT $2`, [ids, DASHBOARD_LIST_LIMIT + 1]);
  const artifacts = capped(rows.rows);
  return {
    entries: artifacts.entries.map((row) => ({
      projectId: row.project_id, artifactId: row.id, type: row.type, validity: artifactValidity(row), summary: row.summary,
      ...nodeOf(roadmaps, row.project_id, { conceptId: row.node_id }),
    })),
    reached: artifacts.reached,
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const lineOf = (value: unknown): number | undefined => typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined;
function referenceOf(value: unknown): CodeReference | null {
  if (!isObject(value) || typeof value.path !== 'string' || value.path === '') return null;
  const startLine = lineOf(value.startLine);
  const endLine = lineOf(value.endLine);
  return { path: value.path, ...(startLine === undefined ? {} : { startLine }), ...(endLine === undefined ? {} : { endLine }) };
}
function changeOf(value: unknown): ReferenceChange | null {
  if (!isObject(value)) return null;
  const reference = referenceOf(value.reference);
  if (!reference) return null;
  if (value.status === 'moved' || value.status === 'renamed') {
    const updatedReference = referenceOf(value.updatedReference);
    return updatedReference ? { reference, status: value.status, updatedReference } : null;
  }
  return value.status === 'changed' || value.status === 'deleted' ? { reference, status: value.status } : null;
}

/**
 * The references to the code of the roadmap in force, checked against the report of the current copy of the repository (G18). A roadmap or a report
 * older than these fields, or one without references, has no case.
 */
function readCodeReferences(ids: readonly string[], roadmaps: Roadmaps): { entries: PersonalDashboard['reliability']['codeReferences'][number][]; reached: boolean } {
  const references: PersonalDashboard['reliability']['codeReferences'][number][] = [];
  for (const projectId of ids) {
    const row = roadmaps.get(projectId);
    if (!row) continue;
    const concepts = isObject(row.proposal) && Array.isArray(row.proposal.concepts) ? row.proposal.concepts : [];
    const held = concepts.flatMap((concept) => isObject(concept) && Array.isArray(concept.codeRefs) ? concept.codeRefs.map(referenceOf) : [])
      .filter((reference): reference is CodeReference => reference !== null);
    const changes = isObject(row.changeReport) && Array.isArray(row.changeReport.references)
      ? row.changeReport.references.map(changeOf).filter((change): change is ReferenceChange => change !== null) : [];
    for (const entry of codeReferenceValidities(held, changes)) references.push({ projectId, ...entry });
  }
  return capped(references);
}
