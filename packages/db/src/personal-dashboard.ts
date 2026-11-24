import type { Pool, PoolClient } from 'pg';
import {
  artifactValidity, codeReferenceValidities, evaluationFailureKind, summariseCalls,
  type ArtifactValidity, type CodeReference, type CodeReferenceValidity, type CostTotals, type EvaluationFailureKind, type RecordedCall, type ReferenceChange,
} from '@mentat/engine';
import type { OperationsLatency } from '@mentat/contract';
import { readProjectCalls } from './session-costs';
import { readLatencies } from './tester-operations';

/** Every list of the dashboard holds the most recent cases only, most recent first; the counts and the latencies cover the whole history. */
export const DASHBOARD_LIST_LIMIT = 100;

export interface PersonalDashboard {
  /** The projects read: all of the owner's, or the one asked for. */
  readonly projects: readonly { readonly projectId: string; readonly topic: string }[];
  /** Test accounts read their own dashboard, but their data never enters the real sample of §17. */
  readonly realSample: boolean;
  /** Signals to improve the path, never a penalty: nothing here enters an evidence, a measure or a selection. */
  readonly experience: {
    readonly perceivedDifficulty: { readonly easy: number; readonly effortful: number; readonly very_hard: number; readonly skipped: number; readonly sampleSize: number };
    /** Tutor answers stopped by the learner. */
    readonly interruptions: number;
    /** Requests to go on to the next node. */
    readonly continueRequests: number;
    /** «Riformula» choices and reports of an artifact. */
    readonly feedback: { readonly rephrase: number; readonly reports: number };
  };
  /** Verdicts, contestations, Reviewer errors and technical failures apart: a cycle without a verdict is never a `fail`. */
  readonly reviewer: {
    readonly outcomes: { readonly pass: number; readonly partial: number; readonly fail: number };
    readonly contested: number;
    readonly reviewerErrors: number;
    readonly technicalFailures: number;
  };
  readonly reliability: {
    /** Answers whose evaluation ended without a verdict and was not evaluated since. */
    readonly unresolvedErrors: readonly { readonly projectId: string; readonly exerciseId: string; readonly kind: EvaluationFailureKind }[];
    /** Exercises out of the pool whose replacement is not ready: `pending`, `failed` (or held), or `none` when none was queued. */
    readonly suspendedContents: readonly { readonly projectId: string; readonly itemId: string; readonly reason: string; readonly retiredAt: string; readonly replacement: 'pending' | 'failed' | 'none' }[];
    readonly artifacts: readonly { readonly projectId: string; readonly artifactId: string; readonly type: string; readonly validity: ArtifactValidity }[];
    readonly codeReferences: readonly { readonly projectId: string; readonly reference: string; readonly validity: CodeReferenceValidity }[];
  };
  readonly performance: { readonly latencies: readonly OperationsLatency[]; readonly costs: CostTotals };
}

export type PersonalDashboardOutcome = { kind: 'ok'; view: PersonalDashboard } | { kind: 'not_found' };

const count = (value: string | number | null | undefined): number => Number(value ?? 0);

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
  const projects = await client.query<{ id: string; topic: string }>(
    `SELECT id, topic FROM projects WHERE account_id = $1 AND ($2::uuid IS NULL OR id = $2::uuid) ORDER BY created_at DESC, id`, [input.accountId, input.projectId ?? null]);
  if (input.projectId !== undefined && projects.rowCount === 0) return { kind: 'not_found' };
  const ids = projects.rows.map((row) => row.id);
  const calls: RecordedCall[] = [];
  for (const projectId of ids) calls.push(...await readProjectCalls(client, projectId));
  const failures = await readEvaluationFailures(client, ids);
  return {
    kind: 'ok',
    view: {
      projects: projects.rows.map((row) => ({ projectId: row.id, topic: row.topic })),
      realSample: !account.rows[0].is_test,
      experience: await readExperience(client, ids),
      reviewer: { ...await readVerdicts(client, ids), ...failures.counts },
      reliability: {
        unresolvedErrors: failures.unresolved,
        suspendedContents: await readSuspendedContents(client, ids),
        artifacts: await readArtifacts(client, ids),
        codeReferences: await readCodeReferences(client, ids),
      },
      performance: { latencies: await readLatencies(client, ids), costs: summariseCalls(calls) },
    },
  };
}

async function readExperience(client: PoolClient, ids: readonly string[]): Promise<PersonalDashboard['experience']> {
  const difficulty = await client.query<{ choice: string | null; status: string; n: string }>(
    `SELECT perceived_difficulty AS choice, difficulty_status AS status, count(*) AS n FROM exercise_administrations
     WHERE project_id = ANY($1::uuid[]) AND difficulty_status <> 'pending' GROUP BY 1, 2`, [ids]);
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

async function readVerdicts(client: PoolClient, ids: readonly string[]): Promise<Pick<PersonalDashboard['reviewer'], 'outcomes' | 'contested'>> {
  const outcomes = await client.query<{ outcome: string; n: string }>(
    `SELECT e.outcome, count(*) AS n FROM exercise_administrations x JOIN exercise_evidences e ON e.exercise_id = x.id
     WHERE x.project_id = ANY($1::uuid[]) GROUP BY e.outcome`, [ids]);
  const of = (outcome: string) => count(outcomes.rows.find((row) => row.outcome === outcome)?.n);
  const contested = await client.query<{ n: string }>('SELECT count(*) AS n FROM evidence_contestations WHERE project_id = ANY($1::uuid[])', [ids]);
  return { outcomes: { pass: of('pass'), partial: of('partial'), fail: of('fail') }, contested: count(contested.rows[0]?.n) };
}

/**
 * Every evaluation cycle closed in error, told apart by the invocation that ended it (the last one Mentat sent: a rejection or a configuration error was never
 * executed). An administration still in error is an unresolved case, of the kind of its latest cycle.
 */
async function readEvaluationFailures(client: PoolClient, ids: readonly string[]): Promise<{
  counts: Pick<PersonalDashboard['reviewer'], 'reviewerErrors' | 'technicalFailures'>; unresolved: PersonalDashboard['reliability']['unresolvedErrors'];
}> {
  const runs = await client.query<{ project_id: string; exercise_id: string; unresolved: boolean; attempt_class: string | null; cause: string | null; validation: string | null; ended: boolean }>(
    `SELECT x.project_id, x.exercise_id, x.unresolved, last.attempt_class, last.cause, last.validation, last.attempt_class IS NOT NULL AS ended
     FROM (SELECT x.project_id, x.id AS exercise_id, x.evaluation_status = 'error' AS unresolved, r.id AS run_id, r.closed_at, r.cycle_number
           FROM exercise_administrations x JOIN exercise_evaluation_runs r ON r.exercise_id = x.id
           WHERE x.project_id = ANY($1::uuid[]) AND r.status = 'error') x
     LEFT JOIN LATERAL (SELECT COALESCE(a.attempt_class, a.status) AS attempt_class, a.cause, a.validation FROM provider_attempts a
       WHERE a.evaluation_run_id = x.run_id AND COALESCE(a.attempt_class, a.status) NOT IN ('rejected', 'configuration_error')
       ORDER BY a.attempt_number DESC LIMIT 1) last ON true
     ORDER BY x.closed_at DESC NULLS LAST, x.cycle_number DESC, x.exercise_id`, [ids]);
  let reviewerErrors = 0;
  let technicalFailures = 0;
  const unresolved: { projectId: string; exerciseId: string; kind: EvaluationFailureKind }[] = [];
  const seen = new Set<string>();
  for (const run of runs.rows) {
    const kind = evaluationFailureKind(run.ended ? { attemptClass: run.attempt_class, cause: run.cause, validation: run.validation } : null);
    if (kind === 'reviewer_error') reviewerErrors += 1; else technicalFailures += 1;
    // The rows come most recent first: the first cycle of an administration is its latest one.
    if (run.unresolved && !seen.has(run.exercise_id) && unresolved.length < DASHBOARD_LIST_LIMIT) unresolved.push({ projectId: run.project_id, exerciseId: run.exercise_id, kind });
    seen.add(run.exercise_id);
  }
  return { counts: { reviewerErrors, technicalFailures }, unresolved };
}

/** A retired exercise stays a suspended content until one of its replacements is admitted to the pool (E14, E16, E18). */
async function readSuspendedContents(client: PoolClient, ids: readonly string[]): Promise<PersonalDashboard['reliability']['suspendedContents']> {
  const rows = await client.query<{ project_id: string; item_id: string; reason: string; retired_at: Date; admitted: boolean; pending: boolean; failed: boolean }>(
    `SELECT r.project_id, r.item_id, r.reason, r.retired_at,
            COALESCE(bool_or(p.status = 'admitted'), false) AS admitted, COALESCE(bool_or(p.status = 'pending'), false) AS pending,
            COALESCE(bool_or(p.status IN ('failed', 'hold')), false) AS failed
     FROM exercise_item_retirements r
     LEFT JOIN exercise_preparations p ON p.project_id = r.project_id AND p.replaces_item_id = r.item_id
     WHERE r.project_id = ANY($1::uuid[])
     GROUP BY r.project_id, r.item_id, r.reason, r.retired_at
     HAVING NOT COALESCE(bool_or(p.status = 'admitted'), false)
     ORDER BY r.retired_at DESC, r.item_id LIMIT $2`, [ids, DASHBOARD_LIST_LIMIT]);
  return rows.rows.map((row) => ({
    projectId: row.project_id, itemId: row.item_id, reason: row.reason, retiredAt: row.retired_at.toISOString(),
    replacement: row.pending ? 'pending' : row.failed ? 'failed' : 'none',
  }));
}

async function readArtifacts(client: PoolClient, ids: readonly string[]): Promise<PersonalDashboard['reliability']['artifacts']> {
  const rows = await client.query<{ project_id: string; id: string; type: string; status: string; retired: boolean; outcome: string | null }>(
    `SELECT s.project_id, s.id, s.type, s.status, s.retired_at IS NOT NULL AS retired, o.kind AS outcome
     FROM static_artifacts s JOIN work_items w ON w.id = s.work_id
     LEFT JOIN LATERAL (SELECT e.kind FROM artifact_events e WHERE e.chart_id = s.id AND e.kind IN ('report', 'browser_failure') ORDER BY e.version DESC LIMIT 1) o ON true
     WHERE s.project_id = ANY($1::uuid[]) ORDER BY w.accepted_at DESC, s.id DESC LIMIT $2`, [ids, DASHBOARD_LIST_LIMIT]);
  return rows.rows.map((row) => ({ projectId: row.project_id, artifactId: row.id, type: row.type, validity: artifactValidity(row) }));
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
async function readCodeReferences(client: PoolClient, ids: readonly string[]): Promise<PersonalDashboard['reliability']['codeReferences']> {
  const rows = await client.query<{ project_id: string; proposal: unknown; change_report: unknown }>(
    `SELECT r.project_id, r.proposal, snapshot.change_report FROM project_roadmaps r
     LEFT JOIN repository_sources source ON source.project_id = r.project_id LEFT JOIN repository_snapshots snapshot ON snapshot.id = source.current_snapshot_id
     WHERE r.project_id = ANY($1::uuid[]) AND r.status = 'approved'`, [ids]);
  const order = new Map(ids.map((id, index) => [id, index]));
  const references: { projectId: string; reference: string; validity: CodeReferenceValidity }[] = [];
  for (const row of [...rows.rows].sort((left, right) => (order.get(left.project_id) ?? 0) - (order.get(right.project_id) ?? 0))) {
    const concepts = isObject(row.proposal) && Array.isArray(row.proposal.concepts) ? row.proposal.concepts : [];
    const held = concepts.flatMap((concept) => isObject(concept) && Array.isArray(concept.codeRefs) ? concept.codeRefs.map(referenceOf) : [])
      .filter((reference): reference is CodeReference => reference !== null);
    const changes = isObject(row.change_report) && Array.isArray(row.change_report.references)
      ? row.change_report.references.map(changeOf).filter((change): change is ReferenceChange => change !== null) : [];
    for (const entry of codeReferenceValidities(held, changes)) {
      if (references.length < DASHBOARD_LIST_LIMIT) references.push({ projectId: row.project_id, ...entry });
    }
  }
  return references;
}
