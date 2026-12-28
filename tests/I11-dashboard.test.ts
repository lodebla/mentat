// I11: who reads the personal dashboard, and how it reads a history inserted by SQL as the product wrote it before this ticket: the voluntary time of the
// self-assessment out of the evaluation wait, cycles without a verdict told apart and never a `fail`, suspended contents until a replacement is admitted,
// references to the code checked against the report of the current copy.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PersonalDashboardView } from '../packages/contract/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatApiError, MentatClient } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const NOTE = 'Ritirato a mano dal learner i11';
// The Tutor's tool argument (`goal`) is part of the reserved trace of the turn: never in the dashboard, which shows the summary the learner sees.
const TUTOR_GOAL = 'Argomento riservato del Tutor i11';
const RESERVED = /"(goal|rating\w*|elo\w*|prediction\w*|predictedProbability|rawOutput|providerPrompt|systemPrompt|trace\w*)"\s*:/i;
const PHASES = ['tutor_first_token', 'tutor_turn_end', 'evaluation_wait', 'roadmap_generation', 'pool_generation', 'queue_wait'] as const;
const noPhaseReached = Object.fromEntries(PHASES.map((phase) => [phase, false]));
const nothingReached = { unresolvedErrors: false, suspendedContents: false, artifacts: false, codeReferences: false, calls: false, phases: noPhaseReached };
let environment: TestEnvironment;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
let accountId = '';
let modelConfigId = '';

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

/** The dashboard as the SDK reads it with this session (none: signed out): a 200 answer passes the contract's schema, a refusal keeps its status. */
async function read(sessionCookie: string, projectId?: string): Promise<{ status: number; view: PersonalDashboardView | null }> {
  const reader = new MentatClient({
    baseUrl: environment.baseUrl!,
    fetch: (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (sessionCookie) headers.set('cookie', sessionCookie);
      return fetch(input, { ...init, headers });
    },
  });
  try {
    return { status: 200, view: await reader.getPersonalDashboard(projectId === undefined ? {} : { projectId }) };
  } catch (error) {
    if (error instanceof MentatApiError) return { status: error.status, view: null };
    throw error;
  }
}

async function login(identifier: string, password: string): Promise<string> {
  const response = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier, password }) });
  expect(response.status).toBe(200);
  return response.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
}

const t0 = new Date('2026-10-01T10:00:00.000Z');
const at = (seconds: number) => new Date(t0.getTime() + seconds * 1_000);

async function insertProject(owner: string, topic: string): Promise<string> {
  const projectId = randomUUID();
  await database.pool.query(`INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1, $2, $3, 'ready', $4, $4)`, [projectId, owner, topic, t0]);
  return projectId;
}

describe('I11: personal dashboard, access and history before I11', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: false });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i11-dash@example.test', password: 'a-long-i11-dash-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], 'http://127.0.0.1:9/v1\n');
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    modelConfigId = (await client.configureModel({ role: 'reviewer', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'reviewer', endpointCredentialId, apiKeyCredentialId: null, parameters: {} })).modelConfigId;
    accountId = (await client.listAccounts()).find((account) => account.email === 'i11-dash@example.test')!.accountId;
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  }, 60_000);

  it('is read only by its owner: another account, the administrator too, finds none of its projects', async () => {
    const projectId = await insertProject(accountId, 'Dashboard del titolare');
    expect((await read('')).status).toBe(401);
    const own = await read(cookie, projectId);
    expect(own.status).toBe(200);
    expect(own.view!.projects).toEqual([{ projectId, topic: 'Dashboard del titolare', archived: false }]);

    await client.createAccount({ email: 'i11-dash-other@example.test', password: 'a-long-i11-dash-other-password', birthYear: 1991 });
    const otherCookie = await login('i11-dash-other@example.test', 'a-long-i11-dash-other-password');
    const otherAccountId = (await client.listAccounts()).find((account) => account.email === 'i11-dash-other@example.test')!.accountId;
    const otherProjectId = await insertProject(otherAccountId, 'Progetto di un altro');
    expect((await read(otherCookie, projectId)).status).toBe(404);
    expect((await read(cookie, otherProjectId)).status).toBe(404);
    expect((await read(cookie, 'not-a-project')).status).toBe(404);
    const others = await read(otherCookie);
    expect(others.view!.projects).toEqual([{ projectId: otherProjectId, topic: 'Progetto di un altro', archived: false }]);
    expect(JSON.stringify(others.view)).not.toContain(projectId);
    expect(JSON.stringify((await read(cookie)).view)).not.toContain(otherProjectId);
    expect(others.view!.realSample).toBe(true);
    // A test account reads its own dashboard, outside the real sample.
    await client.createAccount({ email: 'i11-dash-tester@example.test', password: 'a-long-i11-dash-tester-password', birthYear: 1992, isTest: true });
    const testerCookie = await login('i11-dash-tester@example.test', 'a-long-i11-dash-tester-password');
    expect((await read(testerCookie)).view).toMatchObject({ projects: [], realSample: false });
  }, 120_000);

  it('reads a history inserted by SQL, also from before I11, without a penalty, a `fail` for a failure or the voluntary time in the wait', async () => {
    const projectId = await insertProject(accountId, 'Storico precedente');
    const pool = database.pool;
    const empty = (await read(cookie, projectId)).view!;
    expect(empty).toMatchObject({
      realSample: true,
      experience: { perceivedDifficulty: { easy: 0, effortful: 0, very_hard: 0, skipped: 0, uncertain: 0, sampleSize: 0 }, interruptions: 0, continueRequests: 0, feedback: { rephrase: 0, reports: 0 } },
      reviewer: { outcomes: { pass: 0, partial: 0, fail: 0 }, contested: 0, reviewerErrors: 0, technicalFailures: 0 },
      reliability: { unresolvedErrors: [], suspendedContents: [], artifacts: [], codeReferences: [] },
      performance: { costs: { calls: 0, callsWithoutKnownCost: 0, knownTotalUsd: null } },
      limits: { listEntries: 100, samplesPerPhase: 1_000, callsPerProject: 1_000, reached: nothingReached },
    });
    for (const latency of empty.performance.latencies) expect(latency).toMatchObject({ median: null, p95: null, sampleSize: 0 });

    const work = async (status: string, accepted: number, completed: number) => {
      const id = randomUUID();
      await pool.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at, outcome) VALUES ($1, $2, $3, $4, 'evaluate_exercise', $5, 1, $6, $7, '{}'::jsonb)`,
        [id, accountId, randomUUID(), projectId, status, at(accepted), at(completed)]);
      return id;
    };
    /** An answered administration: answered at `answered`, self-assessed at `reported` (or skipped), in the given evaluation status. */
    const administration = async (status: string, answered: number, reported: number, difficulty: 'easy' | 'effortful' | 'very_hard' | null, skipReason = 'cannot_say') => {
      const id = randomUUID();
      await pool.query(`INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, shown_at, evaluation_status, failure_reason, answer, answered_at,
          answer_event_id, difficulty_status, perceived_difficulty, difficulty_skip_reason, difficulty_reported_at)
        VALUES ($1, $2, $3, $4::jsonb, 't1', '1', $5, $6, $7, '{"kind":"answer"}'::jsonb, $8, $9, $10, $11, $12, $13)`,
      [id, accountId, projectId, JSON.stringify({ itemId: randomUUID(), type: 'open_short' }), at(answered - 30), status, status === 'error' ? 'limit_reached' : null, at(answered),
        randomUUID(), difficulty ? 'recorded' : 'skipped', difficulty, difficulty ? null : skipReason, at(reported)]);
      return id;
    };
    const run = async (exerciseId: string, cycle: number, status: string, created: number, closed: number, invocations: { attemptClass: string; cause?: string; validation?: string }[], failureReason = 'limit_reached') => {
      const runId = randomUUID();
      const workId = await work(status === 'evaluated' ? 'completed' : 'failed', created, closed);
      await pool.query(`INSERT INTO exercise_evaluation_runs (id, exercise_id, work_id, cycle_number, status, failure_reason, created_at, closed_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [runId, exerciseId, workId, cycle, status, status === 'error' ? failureReason : null, at(created), at(closed)]);
      for (const [index, invocation] of invocations.entries()) {
        await pool.query(`INSERT INTO provider_attempts (id, evaluation_run_id, work_id, cycle_id, model_config_id, role, attempt_number, status, attempt_class, cause, validation, started_at, completed_at, cost_provenance)
          VALUES ($1, $2, $3, $2, $4, 'reviewer', $5, $6, $6, $7, $8, $9, $9, 'unknown')`,
        [randomUUID(), runId, workId, modelConfigId, index + 1, invocation.attemptClass, invocation.cause ?? null, invocation.validation ?? null, at(closed - 1)]);
      }
      return runId;
    };
    const evidence = async (exerciseId: string, runId: string, outcome: string, created: number, reviewerVersion: string | null = 'reviewer') => {
      const id = randomUUID();
      await pool.query(`INSERT INTO exercise_evidences (id, exercise_id, evaluation_run_id, account_id, project_id, target_id, target_revision, outcome, criteria, detail, answered_at, reviewer_version, engine_version, policy_version, created_at)
        VALUES ($1, $2, $3, $4, $5, 't1', '1', $6, '[]'::jsonb, '{}'::jsonb, $7, $8, 'engine', 'policy', $7)`, [id, exerciseId, runId, accountId, projectId, outcome, at(created), reviewerVersion]);
      return id;
    };

    // Ten voluntary minutes on the self-assessment, then 12 s of evaluation: the wait is 12 s.
    const slow = await administration('evaluated', 100, 700, 'very_hard');
    const slowRun = await run(slow, 1, 'evaluated', 100, 712, [{ attemptClass: 'received', validation: 'accepted' }]);
    const slowEvidence = await evidence(slow, slowRun, 'fail', 712);
    await pool.query(`INSERT INTO evidence_contestations (event_id, project_id, evidence_id, exercise_id, seq, reason, case_record, contested_at) VALUES ($1, $2, $3, $4, 1, null, '{}'::jsonb, $5)`,
      [randomUUID(), projectId, slowEvidence, slow, at(800)]);
    // The Reviewer answered something that is not a verdict, twice: unresolved Reviewer error.
    const refused = await administration('error', 1000, 1010, 'effortful');
    await run(refused, 1, 'error', 1000, 1014, [{ attemptClass: 'received', validation: 'refused' }, { attemptClass: 'failed', cause: 'invalid_output' }]);
    // A provider fault without a verdict, then a new cycle evaluated: a technical failure, resolved, and the verdict is the only outcome.
    const recovered = await administration('evaluated', 2000, 2002, 'easy');
    await run(recovered, 1, 'error', 2000, 2005, [{ attemptClass: 'failed', cause: 'provider_fault' }, { attemptClass: 'failed', cause: 'provider_fault' }]);
    const recoveredRun = await run(recovered, 2, 'evaluated', 2100, 2104, [{ attemptClass: 'received', validation: 'accepted' }]);
    await evidence(recovered, recoveredRun, 'pass', 2104);
    // No invocation ever sent (the disclosure was missing): an unresolved technical failure, outside the evaluation wait.
    const neverSent = await administration('error', 3000, 3000, null);
    await run(neverSent, 1, 'error', 3000, 3001, [{ attemptClass: 'rejected' }]);
    // «Non lo so»: a deterministic `fail`, not the Reviewer's, and no self-assessment asked.
    const dontKnow = await administration('evaluated', 3500, 3500, null, 'dont_know');
    await evidence(dontKnow, await run(dontKnow, 1, 'evaluated', 3500, 3500, []), 'fail', 3500, null);
    // The closed scorer could not apply to the item: a problem of the content, neither a Reviewer error nor a technical failure.
    const invalidItem = await administration('error', 3600, 3600, 'easy');
    await run(invalidItem, 1, 'error', 3600, 3600, [], 'invalid_item');
    // A refused answer, then only rejections of a busy provider: it ended for the provider, a technical failure.
    const busy = await administration('error', 3700, 3701, 'effortful');
    await run(busy, 1, 'error', 3700, 3705, [{ attemptClass: 'received', validation: 'refused' }, { attemptClass: 'rejected' }]);

    // A stopped Tutor answer, a request to proceed and a «Riformula» choice.
    const sessionId = randomUUID();
    await pool.query(`INSERT INTO learning_sessions (id, account_id, project_id, node_id, status, activation_version, started_at, activated_at) VALUES ($1, $2, $3, 'joins', 'active', 1, $4, $4)`, [sessionId, accountId, projectId, t0]);
    const turnId = randomUUID();
    await pool.query(`INSERT INTO tutor_turns (id, session_id, project_id, account_id, activation_version, status, started_at, completed_at, stopped_by_learner) VALUES ($1, $2, $3, $4, 1, 'failed', $5, $6, true)`,
      [turnId, sessionId, projectId, accountId, at(4000), at(4003)]);
    await pool.query(`INSERT INTO project_events (project_id, seq, event_id, event_type, occurred_at, recorded_at, refs, data)
      VALUES ($1, 1, $2, 'next_node_requested', $3, $3, jsonb_build_object('sessionId', $4::text), '{"activationVersion":1}'::jsonb)`, [projectId, randomUUID(), at(4010), sessionId]);
    // A diagram the Tutor asked for and a block of steps the learner reported (T20): the diagram is valid, the block reported, both with the summary shown.
    const entry = async (seq: number) => {
      const id = randomUUID();
      await pool.query(`INSERT INTO tutor_entries (id, session_id, project_id, turn_id, seq, author, text, action) VALUES ($1, $2, $3, $4, $5, 'tutor', 'Guarda qui.', 'artifact')`,
        [id, sessionId, projectId, turnId, seq]);
      return id;
    };
    const diagramId = randomUUID();
    await pool.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at) VALUES ($1, $2, $1, $3, 'generate_artifact', 'completed', 1, $4, $4)`,
      [diagramId, accountId, projectId, at(4001)]);
    await pool.query(`INSERT INTO static_artifacts (id, work_id, entry_id, session_id, project_id, type, goal, status, svg, semantic_summary) VALUES ($1, $1, $2, $3, $4, 'diagram', $5, 'ready', '<svg/>', 'Il flusso di una join')`,
      [diagramId, await entry(1), sessionId, projectId, TUTOR_GOAL]);
    const blockId = randomUUID();
    await pool.query(`INSERT INTO tutor_blocks (id, entry_id, session_id, project_id, type, content, semantic_summary) VALUES ($1, $2, $3, $4, 'steps', '{}'::jsonb, 'I passi di una join')`,
      [blockId, await entry(2), sessionId, projectId]);
    await pool.query(`INSERT INTO artifact_events (id, artifact_id, project_id, version, kind, value, created_at, presentation_session_id) VALUES ($1, $2, $3, 1, 'report', '{}'::jsonb, $4, $5)`,
      [randomUUID(), blockId, projectId, at(4005), sessionId]);

    // Retired items: one replaced, one retired by hand without a replacement, one whose replacement failed.
    const preparation = async (status: string, itemId: string | null, replaces: string | null) => {
      const workId = randomUUID();
      await pool.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at) VALUES ($1, $2, $3, $4, 'prepare_exercise', 'completed', 1, $5)`,
        [workId, accountId, randomUUID(), projectId, t0]);
      await pool.query(`INSERT INTO exercise_preparations (work_id, project_id, target_id, target_revision, target_statement, level, roadmap_version, status, item_id, replaces_item_id)
        VALUES ($1, $2, 't1', '1', 'Spiegare una join', 2, 1, $3, $4, $5)`, [workId, projectId, status, itemId, replaces]);
      return workId;
    };
    const retire = async (itemId: string, reason: string, seconds: number) => {
      const workId = await preparation('admitted', itemId, null);
      await pool.query(`INSERT INTO exercise_item_retirements (project_id, item_id, work_id, reason, note, target_id, target_revision, level, retired_at) VALUES ($1, $2, $3, $4, $5, 't1', '1', 2, $6)`,
        [projectId, itemId, workId, reason, reason === 'manual' ? NOTE : null, at(seconds)]);
    };
    await retire('item-replaced', 'contested', 5000);
    await preparation('admitted', 'item-replacement', 'item-replaced');
    await retire('item-manual', 'manual', 5100);
    await retire('item-revision', 'revision_changed', 5200);
    await preparation('failed', null, 'item-revision');

    // A roadmap in force with references to the code, and the report of the current copy of the repository.
    await pool.query(`INSERT INTO project_roadmaps (project_id, version, status, proposal, performance_version) VALUES ($1, 1, 'approved', $2::jsonb, 1)`, [projectId, JSON.stringify({
      version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [], codeRefs: [{ path: 'src/join.ts', startLine: 1, endLine: 9 }, { path: 'src/moved.ts', startLine: 3, endLine: 4 }] }],
      targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }], performances: [],
    })]);
    const sourceId = randomUUID();
    const snapshotId = randomUUID();
    await pool.query(`INSERT INTO repository_sources (id, account_id, project_id, url, ref, created_at) VALUES ($1, $2, $3, 'https://example.test/i11.git', 'main', $4)`, [sourceId, accountId, projectId, t0]);
    await pool.query(`INSERT INTO repository_snapshots (id, source_id, account_id, project_id, commit_id, ref, counts, import_report, excluded_paths, change_report, created_at)
      VALUES ($1, $2, $3, $4, $5, 'main', '{"files":1,"bytes":1,"excluded":0}'::jsonb, '{"counts":{"files":1,"bytes":1,"excluded":0},"excluded":[],"excludedByReason":{}}'::jsonb, '[]'::jsonb, $6::jsonb, $7)`,
    [snapshotId, sourceId, accountId, projectId, 'a'.repeat(40), JSON.stringify({ previousSnapshotId: randomUUID(), references: [
      { reference: { path: 'src/old.ts', startLine: 3, endLine: 4 }, status: 'moved', updatedReference: { path: 'src/moved.ts', startLine: 3, endLine: 4 } },
      { reference: { path: 'src/join.ts', startLine: 1, endLine: 9 }, status: 'changed' },
      { reference: { path: 'src/gone.ts', startLine: 7 }, status: 'deleted' },
    ] }), t0]);
    await pool.query('UPDATE repository_sources SET current_snapshot_id = $2 WHERE id = $1', [sourceId, snapshotId]);

    const view = (await read(cookie, projectId)).view!;
    expect(view.experience).toEqual({
      perceivedDifficulty: { easy: 2, effortful: 2, very_hard: 1, skipped: 0, uncertain: 1, sampleSize: 5 }, interruptions: 1, continueRequests: 1, feedback: { rephrase: 0, reports: 1 },
    });
    expect(view.reviewer).toEqual({ outcomes: { pass: 1, partial: 0, fail: 1 }, contested: 1, reviewerErrors: 1, technicalFailures: 3 });
    // Each case names its node in words and by id, so the page can open it.
    expect(view.reliability.unresolvedErrors).toEqual([
      { projectId, exerciseId: busy, kind: 'technical', node: 'Join', nodeId: 'joins' },
      { projectId, exerciseId: invalidItem, kind: 'invalid_item', node: 'Join', nodeId: 'joins' },
      { projectId, exerciseId: neverSent, kind: 'technical', node: 'Join', nodeId: 'joins' },
      { projectId, exerciseId: refused, kind: 'reviewer_error', node: 'Join', nodeId: 'joins' },
    ]);
    expect(view.reliability.artifacts).toEqual([
      { projectId, artifactId: blockId, type: 'steps', validity: 'reported', summary: 'I passi di una join', node: 'Join', nodeId: 'joins' },
      { projectId, artifactId: diagramId, type: 'diagram', validity: 'valid', summary: 'Il flusso di una join', node: 'Join', nodeId: 'joins' },
    ]);
    expect(view.reliability.suspendedContents).toEqual([
      { projectId, itemId: 'item-revision', reason: 'revision_changed', retiredAt: at(5200).toISOString(), replacement: 'failed', node: 'Join' },
      { projectId, itemId: 'item-manual', reason: 'manual', retiredAt: at(5100).toISOString(), replacement: 'none', node: 'Join' },
    ]);
    expect(view.reliability.codeReferences).toEqual([
      { projectId, reference: 'src/join.ts:1-9', validity: 'changed' },
      { projectId, reference: 'src/moved.ts:3-4', validity: 'moved' },
      { projectId, reference: 'src/gone.ts:7', validity: 'deleted' },
    ]);
    const latency = (phase: string) => view.performance.latencies.find((entry) => entry.phase === phase);
    // Evaluated in 12 s and 4 s, failed in 4 s, 3 s, 1 s and 4 s: the ten minutes of the self-assessment are never part of it.
    expect(latency('evaluation_wait')).toEqual({ phase: 'evaluation_wait', median: 4_000, p95: 12_000, sampleSize: 6 });
    expect(latency('tutor_turn_end')).toEqual({ phase: 'tutor_turn_end', median: 3_000, p95: 3_000, sampleSize: 1 });
    // Every recorded call of the history has an unknown cost: counted, never a zero.
    expect(view.performance.costs).toMatchObject({ calls: 9, callsWithoutKnownCost: 9, knownTotalUsd: null });
    expect(JSON.stringify(view)).not.toContain(NOTE);
    expect(JSON.stringify(view)).not.toContain(TUTOR_GOAL);
    expect(JSON.stringify(view)).not.toMatch(RESERVED);
    expect(view.limits.reached).toEqual(nothingReached);
    expect(JSON.stringify(view.experience)).not.toMatch(/penalt|malus|score/i);
  }, 120_000);

  it('says which cap it reached, keeps an old unresolved error and counts every errored cycle', async () => {
    const projectId = await insertProject(accountId, 'Tetti della lettura');
    const pool = database.pool;
    const sessionId = randomUUID();
    await pool.query(`INSERT INTO learning_sessions (id, account_id, project_id, node_id, status, activation_version, started_at, activated_at) VALUES ($1, $2, $3, 'joins', 'active', 1, $4, $4)`, [sessionId, accountId, projectId, t0]);
    // 1001 Tutor turns ended at the same instant, one call each: the wait and the costs read the latest 1000, and say so.
    await pool.query(`WITH turns AS (INSERT INTO tutor_turns (id, session_id, project_id, account_id, activation_version, status, started_at, completed_at)
        SELECT gen_random_uuid(), $1, $2, $3, 1, 'completed', $4, $5 FROM generate_series(1, 1001) RETURNING id)
      INSERT INTO provider_attempts (id, tutor_turn_id, work_id, cycle_id, model_config_id, role, attempt_number, status, started_at, completed_at, cost_provenance)
      SELECT gen_random_uuid(), id, gen_random_uuid(), gen_random_uuid(), $6, 'tutor', 1, 'received', $4, $5, 'unknown' FROM turns`, [sessionId, projectId, accountId, at(10), at(12), modelConfigId]);
    // 101 retired items without a replacement: the list shows the latest 100, and says so.
    const preparationId = randomUUID();
    await pool.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at) VALUES ($1, $2, $1, $3, 'prepare_exercise', 'completed', 1, $4)`,
      [preparationId, accountId, projectId, t0]);
    await pool.query(`INSERT INTO exercise_preparations (work_id, project_id, target_id, target_revision, target_statement, level, roadmap_version, status, item_id) VALUES ($1, $2, 't1', '1', 'Spiegare una join', 2, 1, 'admitted', 'item-base')`,
      [preparationId, projectId]);
    await pool.query(`INSERT INTO exercise_item_retirements (project_id, item_id, work_id, reason, target_id, target_revision, level, retired_at)
      SELECT $1, 'item-' || n, $2, 'contested', 't1', '1', 2, $3::timestamptz + n * interval '1 second' FROM generate_series(1, 101) n`, [projectId, preparationId, t0]);
    // An answer still in error since long ago, then 1001 later cycles in error that were evaluated since: the old one stays unresolved, every cycle counts.
    const errored = async (count: number, status: string, closed: number) => (await pool.query<{ exercise_id: string }>(
      `WITH xs AS (INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, shown_at, evaluation_status, failure_reason, answer, answered_at, answer_event_id, difficulty_status, perceived_difficulty, difficulty_reported_at)
          SELECT gen_random_uuid(), $1, $2, jsonb_build_object('itemId', gen_random_uuid(), 'type', 'open_short'), 't1', '1', $3, $4::text, CASE WHEN $4::text = 'error' THEN 'limit_reached' END,
            '{"kind":"answer"}'::jsonb, $3, gen_random_uuid(), 'recorded', 'easy', $3
          FROM generate_series(1, $5::int) RETURNING id),
        works AS (INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at, outcome)
          SELECT id, $1, gen_random_uuid(), $2, 'evaluate_exercise', 'failed', 1, $3, $6, '{}'::jsonb FROM xs RETURNING id)
      INSERT INTO exercise_evaluation_runs (id, exercise_id, work_id, cycle_number, status, failure_reason, created_at, closed_at)
      SELECT gen_random_uuid(), id, id, 1, 'error', 'limit_reached', $3, $6 FROM works RETURNING exercise_id`,
      [accountId, projectId, at(closed - 1), status, count, at(closed)])).rows.map((row) => row.exercise_id);
    const [old] = await errored(1, 'error', 100);
    await errored(1001, 'evaluated', 5000);

    const view = (await read(cookie, projectId)).view!;
    expect(view.reviewer.technicalFailures).toBe(1002);
    expect(view.reliability.unresolvedErrors).toEqual([{ projectId, exerciseId: old, kind: 'technical', node: null, nodeId: null }]);
    expect(view.reliability.suspendedContents).toHaveLength(100);
    expect(view.reliability.suspendedContents[0]).toMatchObject({ itemId: 'item-101' });
    expect(view.performance.latencies.find(({ phase }) => phase === 'tutor_turn_end')).toEqual({ phase: 'tutor_turn_end', median: 2_000, p95: 2_000, sampleSize: 1_000 });
    expect(view.performance.costs).toMatchObject({ calls: 1_000, callsWithoutKnownCost: 1_000, knownTotalUsd: null });
    expect(view.limits).toEqual({
      listEntries: 100, samplesPerPhase: 1_000, callsPerProject: 1_000,
      reached: { ...nothingReached, suspendedContents: true, calls: true, phases: { ...noPhaseReached, tutor_turn_end: true } },
    });
  }, 120_000);
});
