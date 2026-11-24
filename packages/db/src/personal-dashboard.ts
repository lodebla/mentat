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
/** The figures read the most recent observations only: per phase for the waits, per project for the calls, the errored cycles overall. Declared in `limits`. */
export const DASHBOARD_SAMPLE_LIMIT = 1_000;

export interface PersonalDashboard {
  /** The projects read: all of the owner's, or the one asked for; an archived project is read only, nothing can be retried in it. */
  readonly projects: readonly { readonly projectId: string; readonly topic: string; readonly archived: boolean }[];
  /** Test accounts read their own dashboard, but their data never enters the real sample of §17. */
  readonly realSample: boolean;
  /** The caps of the reading: never an older window, always the most recent cases. */
  readonly limits: { readonly listEntries: number; readonly samplesPerPhase: number; readonly callsPerProject: number; readonly errorCycles: number };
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
    /** Answers whose evaluation ended without a verdict and was not evaluated since, with the node of the roadmap in words (`null` when no longer in it). */
    readonly unresolvedErrors: readonly { readonly projectId: string; readonly exerciseId: string; readonly kind: EvaluationFailureKind; readonly node: string | null }[];
    /** Exercises out of the pool whose replacement is not ready: `pending`, `failed` (or held), or `none` when none was queued. */
    readonly suspendedContents: readonly { readonly projectId: string; readonly itemId: string; readonly reason: string; readonly retiredAt: string; readonly replacement: 'pending' | 'failed' | 'none'; readonly node: string | null }[];
    /** Generated diagrams and charts, and the Tutor blocks the learner reported or the browser could not show; `goal` is the Tutor's request (none for a block). */
    readonly artifacts: readonly { readonly projectId: string; readonly artifactId: string; readonly type: string; readonly validity: ArtifactValidity; readonly goal: string | null; readonly node: string | null }[];
    readonly codeReferences: readonly { readonly projectId: string; readonly reference: string; readonly validity: CodeReferenceValidity }[];
  };
  readonly performance: { readonly latencies: readonly OperationsLatency[]; readonly costs: CostTotals };
}

export type PersonalDashboardOutcome = { kind: 'ok'; view: PersonalDashboard } | { kind: 'not_found' };

const count = (value: string | number | null | undefined): number => Number(value ?? 0);

/** The roadmap in force of every project read: its proposal, for the node titles and the references to the code. */
type Roadmaps = ReadonlyMap<string, { readonly proposal: unknown; readonly changeReport: unknown }>;

/** The title of the node a target or a concept of the roadmap in force belongs to; `null` when the roadmap no longer has it. */
function nodeOf(roadmaps: Roadmaps, projectId: string, ids: { targetId?: string; conceptId?: string }): string | null {
  const proposal = roadmaps.get(projectId)?.proposal;
  if (!isObject(proposal)) return null;
  const target = ids.targetId === undefined || !Array.isArray(proposal.targets) ? undefined
    : proposal.targets.find((entry: unknown) => isObject(entry) && entry.id === ids.targetId) as Record<string, unknown> | undefined;
  const conceptId = ids.conceptId ?? (typeof target?.conceptId === 'string' ? target.conceptId : undefined);
  const concept = conceptId === undefined || !Array.isArray(proposal.concepts) ? undefined
    : proposal.concepts.find((entry: unknown) => isObject(entry) && entry.id === conceptId) as Record<string, unknown> | undefined;
  return typeof concept?.title === 'string' ? concept.title : null;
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
  const calls: RecordedCall[] = [];
  for (const projectId of ids) calls.push(...await readProjectCalls(client, projectId, DASHBOARD_SAMPLE_LIMIT));
  const roadmaps = await readRoadmaps(client, ids);
  const failures = await readEvaluationFailures(client, ids, roadmaps);
  return {
    kind: 'ok',
    view: {
      projects: projects.rows.map((row) => ({ projectId: row.id, topic: row.topic, archived: row.archived })),
      realSample: !account.rows[0].is_test,
      limits: { listEntries: DASHBOARD_LIST_LIMIT, samplesPerPhase: DASHBOARD_SAMPLE_LIMIT, callsPerProject: DASHBOARD_SAMPLE_LIMIT, errorCycles: DASHBOARD_SAMPLE_LIMIT },
      experience: await readExperience(client, ids),
      reviewer: { ...await readVerdicts(client, ids), ...failures.counts },
      reliability: {
        unresolvedErrors: failures.unresolved,
        suspendedContents: await readSuspendedContents(client, ids, roadmaps),
        artifacts: await readArtifacts(client, ids, roadmaps),
        codeReferences: readCodeReferences(ids, roadmaps),
      },
      performance: { latencies: await readLatencies(client, ids, DASHBOARD_SAMPLE_LIMIT), costs: summariseCalls(calls) },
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
            (SELECT count(*) FROM tutor_entries WHERE project_id = ANY($1::uuid[]) AND rephrase_choice IS NOT NULL) AS rephrase,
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

/**
 * The most recent evaluation cycles closed in error, told apart by the invocation that ended them and by the reason of the closure (`invalid_item` is the
 * content's, counted in neither). An administration still in error is an unresolved case, of the kind of its latest cycle, with its node in words.
 */
async function readEvaluationFailures(client: PoolClient, ids: readonly string[], roadmaps: Roadmaps): Promise<{
  counts: Pick<PersonalDashboard['reviewer'], 'reviewerErrors' | 'technicalFailures'>; unresolved: PersonalDashboard['reliability']['unresolvedErrors'];
}> {
  const runs = await client.query<{
    project_id: string; exercise_id: string; target_id: string; unresolved: boolean; failure_reason: string | null; attempt_class: string | null; cause: string | null; validation: string | null; ended: boolean;
  }>(
    `SELECT x.project_id, x.exercise_id, x.target_id, x.unresolved, x.failure_reason, last.attempt_class, last.cause, last.validation, last.attempt_class IS NOT NULL AS ended
     FROM (SELECT x.project_id, x.id AS exercise_id, x.target_id, x.evaluation_status = 'error' AS unresolved, r.id AS run_id, r.failure_reason, r.closed_at, r.cycle_number
           FROM exercise_administrations x JOIN exercise_evaluation_runs r ON r.exercise_id = x.id
           WHERE x.project_id = ANY($1::uuid[]) AND r.status = 'error'
           ORDER BY r.closed_at DESC NULLS LAST, r.cycle_number DESC, x.id LIMIT $2) x
     LEFT JOIN LATERAL (SELECT COALESCE(a.attempt_class, a.status) AS attempt_class, a.cause, a.validation FROM provider_attempts a
       WHERE a.evaluation_run_id = x.run_id ORDER BY a.attempt_number DESC LIMIT 1) last ON true
     ORDER BY x.closed_at DESC NULLS LAST, x.cycle_number DESC, x.exercise_id`, [ids, DASHBOARD_SAMPLE_LIMIT]);
  let reviewerErrors = 0;
  let technicalFailures = 0;
  const unresolved: PersonalDashboard['reliability']['unresolvedErrors'][number][] = [];
  const seen = new Set<string>();
  for (const run of runs.rows) {
    const kind = evaluationFailureKind(run.ended ? { attemptClass: run.attempt_class, cause: run.cause, validation: run.validation } : null, run.failure_reason);
    if (kind === 'reviewer_error') reviewerErrors += 1; else if (kind === 'technical') technicalFailures += 1;
    // The rows come most recent first: the first cycle of an administration is its latest one.
    if (run.unresolved && !seen.has(run.exercise_id) && unresolved.length < DASHBOARD_LIST_LIMIT) {
      unresolved.push({ projectId: run.project_id, exerciseId: run.exercise_id, kind, node: nodeOf(roadmaps, run.project_id, { targetId: run.target_id }) });
    }
    seen.add(run.exercise_id);
  }
  return { counts: { reviewerErrors, technicalFailures }, unresolved };
}

/** A retired exercise stays a suspended content until one of its replacements is admitted to the pool (E14, E16, E18). */
async function readSuspendedContents(client: PoolClient, ids: readonly string[], roadmaps: Roadmaps): Promise<PersonalDashboard['reliability']['suspendedContents']> {
  const rows = await client.query<{ project_id: string; item_id: string; reason: string; target_id: string; retired_at: Date; pending: boolean; failed: boolean }>(
    `SELECT r.project_id, r.item_id, r.reason, r.target_id, r.retired_at,
            COALESCE(bool_or(p.status = 'pending'), false) AS pending, COALESCE(bool_or(p.status IN ('failed', 'hold')), false) AS failed
     FROM exercise_item_retirements r
     LEFT JOIN exercise_preparations p ON p.project_id = r.project_id AND p.replaces_item_id = r.item_id
     WHERE r.project_id = ANY($1::uuid[])
     GROUP BY r.project_id, r.item_id, r.reason, r.target_id, r.retired_at
     HAVING NOT COALESCE(bool_or(p.status = 'admitted'), false)
     ORDER BY r.retired_at DESC, r.item_id LIMIT $2`, [ids, DASHBOARD_LIST_LIMIT]);
  return rows.rows.map((row) => ({
    projectId: row.project_id, itemId: row.item_id, reason: row.reason, retiredAt: row.retired_at.toISOString(),
    replacement: row.pending ? 'pending' : row.failed ? 'failed' : 'none', node: nodeOf(roadmaps, row.project_id, { targetId: row.target_id }),
  }));
}

/**
 * The generated diagrams and charts, and the Tutor blocks (`steps`, `compare`) whose latest outcome is a report or a failure to show them: the same cases the
 * reports of Esperienza count. Most recent first in the conversation.
 */
async function readArtifacts(client: PoolClient, ids: readonly string[], roadmaps: Roadmaps): Promise<PersonalDashboard['reliability']['artifacts']> {
  const rows = await client.query<{ project_id: string; id: string; type: string; status: string; retired: boolean; outcome: string | null; goal: string | null; node_id: string }>(
    `SELECT * FROM (
       SELECT s.project_id, s.id, s.type, s.status, s.retired_at IS NOT NULL AS retired, o.kind AS outcome, s.goal, l.node_id, e.seq
       FROM static_artifacts s JOIN tutor_entries e ON e.id = s.entry_id JOIN learning_sessions l ON l.id = s.session_id
       LEFT JOIN LATERAL (SELECT v.kind FROM artifact_events v WHERE v.chart_id = s.id AND v.kind IN ('report', 'browser_failure') ORDER BY v.version DESC LIMIT 1) o ON true
       WHERE s.project_id = ANY($1::uuid[])
       UNION ALL
       SELECT * FROM (SELECT DISTINCT ON (b.id) b.project_id, b.id, b.type, 'ready' AS status, false AS retired, v.kind AS outcome, NULL::text AS goal, l.node_id, e.seq
         FROM artifact_events v JOIN tutor_blocks b ON b.id = v.artifact_id JOIN tutor_entries e ON e.id = b.entry_id JOIN learning_sessions l ON l.id = b.session_id
         WHERE v.project_id = ANY($1::uuid[]) AND v.kind IN ('report', 'browser_failure')
         ORDER BY b.id, v.version DESC) blocks) cases
     ORDER BY seq DESC, id DESC LIMIT $2`, [ids, DASHBOARD_LIST_LIMIT]);
  return rows.rows.map((row) => ({
    projectId: row.project_id, artifactId: row.id, type: row.type, validity: artifactValidity(row), goal: row.goal,
    node: nodeOf(roadmaps, row.project_id, { conceptId: row.node_id }),
  }));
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
function readCodeReferences(ids: readonly string[], roadmaps: Roadmaps): PersonalDashboard['reliability']['codeReferences'] {
  const references: { projectId: string; reference: string; validity: CodeReferenceValidity }[] = [];
  for (const projectId of ids) {
    const row = roadmaps.get(projectId);
    if (!row) continue;
    const concepts = isObject(row.proposal) && Array.isArray(row.proposal.concepts) ? row.proposal.concepts : [];
    const held = concepts.flatMap((concept) => isObject(concept) && Array.isArray(concept.codeRefs) ? concept.codeRefs.map(referenceOf) : [])
      .filter((reference): reference is CodeReference => reference !== null);
    const changes = isObject(row.changeReport) && Array.isArray(row.changeReport.references)
      ? row.changeReport.references.map(changeOf).filter((change): change is ReferenceChange => change !== null) : [];
    for (const entry of codeReferenceValidities(held, changes)) {
      if (references.length < DASHBOARD_LIST_LIMIT) references.push({ projectId, ...entry });
    }
  }
  return references;
}
