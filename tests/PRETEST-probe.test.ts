// PRETEST at the database boundary: the pretest probes a concept first on its highest required level and climbs only past
// a passed probe, serves only items prepared as probes, and its answers are hints: they orient the concept, never make a target learned
// nor raise the study ladder above level 2. The pool and the evaluations are written as rows (no worker, no model); the pretest commands
// and the administrations are the real ones.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { activateLearningSession, administerExercise, calculateProjectLearning, choosePretest, contestEvaluation, createDatabase, exerciseInFlight, projectCandidates, readCoveredTargetIds, readPretestView, readProgressReading, readTestOutView, readTesterPoolDiagnostics, reserveQualityReport, retireContestedItem, retireExerciseItem, sendTutorMessage, settleAssessmentRunAfterPreparation, stopPretest, submitExerciseAnswer, type DatabaseConnection } from '../packages/db/src/index';
import { readPretest } from '../packages/db/src/history-tools';
import { readLimits } from '../packages/instance/src/limits';
import { readProjectSnapshot } from '../apps/web/src/lib/projects';
import { readPretestVerifiedTargets } from '../packages/db/src/learning-progress';
import { applyMigrations, MIGRATION_ADVISORY_LOCK } from '../packages/db/src/migrations';
import { newCommandId } from '../packages/sdk/src/index';
import { createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const T0 = new Date('2026-12-01T09:00:00.000Z');
let environment: TestEnvironment;
let database: DatabaseConnection;
let clock = T0.getTime();
const tick = () => new Date(clock += 60_000);

interface Learner { accountId: string; projectId: string }

/**
 * basi → join → finestre, and «indice» with no targets. The probe of «basi» is b-3 (required level 3, the last of the two at level 3);
 * «join» and «finestre» have one target each.
 */
async function project(): Promise<Learner> {
  const accountId = randomUUID();
  const projectId = randomUUID();
  await database.pool.query('INSERT INTO accounts (id, email, password_hash, created_at) VALUES ($1, $2, $3, $4)', [accountId, `${accountId}@example.test`, 'not-a-hash', T0]);
  await database.pool.query("INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1, $2, 'SQL', 'ready', $3, $3)", [projectId, accountId, T0]);
  await database.pool.query(`INSERT INTO project_roadmaps (project_id, version, status, proposal, performance_version) VALUES ($1, 1, 'approved', $2::jsonb, 1)`, [projectId, JSON.stringify({
    version: '1',
    concepts: [
      { id: 'basi', title: 'Basi', estimatedMinutes: 30, prerequisiteIds: [] },
      { id: 'indice', title: 'Indice', estimatedMinutes: 30, prerequisiteIds: ['basi'] },
      { id: 'join', title: 'Join', estimatedMinutes: 30, prerequisiteIds: ['basi'] },
      { id: 'finestre', title: 'Finestre', estimatedMinutes: 30, prerequisiteIds: ['join'] },
    ],
    targets: [
      { id: 'b-1', conceptId: 'basi', revision: '1', statement: 'Scegliere una colonna', requiredLevel: 2 },
      { id: 'b-2', conceptId: 'basi', revision: '1', statement: 'Filtrare le righe', requiredLevel: 3 },
      { id: 'b-3', conceptId: 'basi', revision: '1', statement: 'Ordinare i risultati', requiredLevel: 3 },
      { id: 'j-1', conceptId: 'join', revision: '1', statement: 'Unire due tabelle', requiredLevel: 2 },
      { id: 'f-1', conceptId: 'finestre', revision: '1', statement: 'Applicare una finestra', requiredLevel: 3 },
    ],
    performances: [],
  })]);
  await database.pool.query('INSERT INTO project_pretest_offers (project_id, offered_at) VALUES ($1, $2)', [projectId, T0]);
  return { accountId, projectId };
}

/** An admitted item of the pool, as a probe or as an ordinary item: closed at level 1, open at levels 2 and 3. */
async function admit(learner: Learner, targetId: string, level: 1 | 2 | 3, itemId: string, purpose: 'study' | 'pretest_probe'): Promise<void> {
  const common = { itemId, knowledgeTarget: targetId, targetRevision: 1, level, difficultyBand: 'easy', estimatedDurationSeconds: 30, version: 1, status: 'validated', prompt: `Domanda ${itemId}` };
  const item = level === 1
    ? { ...common, memoryMeasurement: 'none', type: 'multiple_choice', options: [{ id: 'o1', text: 'Sì', correct: true }, { id: 'o2', text: 'No', correct: false }] }
    : { ...common, memoryMeasurement: 'none', type: 'open_short', referenceAnswer: 'Una risposta.', evaluation: { criteria: [{ id: 'c1', text: 'Nomina la conseguenza.' }, { id: 'c2', text: 'Dice perché.' }] } };
  const workId = randomUUID();
  await database.pool.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at) VALUES ($1, $2, $1, $3, 'prepare_exercise', 'completed', 1, $4, $4)`,
    [workId, learner.accountId, learner.projectId, T0]);
  await database.pool.query(`INSERT INTO exercise_preparations (work_id, project_id, target_id, target_revision, target_statement, level, roadmap_version, status, item_id, final_item, completed_at, purpose)
    VALUES ($1, $2, $3, '1', 'Obiettivo', $4, 1, 'admitted', $5, $6::jsonb, $7, $8)`, [workId, learner.projectId, targetId, level, itemId, JSON.stringify(item), T0, purpose]);
}

/** A probe for every probe target, and ordinary level-2 items on the same targets that are shorter and as easy: the pretest must skip them. */
async function pool(learner: Learner): Promise<void> {
  for (const targetId of ['b-3', 'j-1', 'f-1']) {
    await admit(learner, targetId, 2, `ordinary-${targetId}`, 'study');
    await admit(learner, targetId, 2, `probe-${targetId}`, 'pretest_probe');
  }
}

/** The evaluation of an administered exercise, as the worker records it. */
async function grade(learner: Learner, exerciseId: string, outcome: 'pass' | 'partial' | 'fail'): Promise<void> {
  const answeredAt = tick();
  await database.pool.query(`UPDATE exercise_administrations SET evaluation_status = 'evaluated', answer = '{"kind":"answer"}'::jsonb, answered_at = $2, answer_event_id = $3,
      difficulty_status = 'skipped', difficulty_skip_reason = CASE selection_decision->>'selfAssessment' WHEN 'confidence' THEN 'not_asked' ELSE 'skip' END,
      difficulty_reported_at = $2, confidence_missing = 'not_asked' WHERE id = $1`,
    [exerciseId, answeredAt, randomUUID()]);
  const workId = randomUUID();
  const runId = randomUUID();
  await database.pool.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at) VALUES ($1, $2, $1, $3, 'evaluate_exercise', 'completed', 1, $4, $4)`,
    [workId, learner.accountId, learner.projectId, answeredAt]);
  await database.pool.query(`INSERT INTO exercise_evaluation_runs (id, exercise_id, work_id, cycle_number, status, created_at, closed_at) VALUES ($1, $2, $3, 1, 'evaluated', $4, $4)`,
    [runId, exerciseId, workId, answeredAt]);
  const target = (await database.pool.query<{ target_id: string }>('SELECT target_id FROM exercise_administrations WHERE id = $1', [exerciseId])).rows[0]!.target_id;
  await database.pool.query(`INSERT INTO exercise_evidences (id, exercise_id, evaluation_run_id, account_id, project_id, target_id, target_revision, outcome, criteria, detail, answered_at, engine_version, policy_version, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, 1, $7, '[]'::jsonb, '{}'::jsonb, $8, 'engine', 'policy', $8)`, [randomUUID(), exerciseId, runId, learner.accountId, learner.projectId, target, outcome, answeredAt]);
}

interface PretestState { runId: string | null; status: string; limit: number; answered: number; conclusionReason: string | null; currentExerciseId: string | null; offer: { message: string } }

async function pretestView(learner: Learner): Promise<PretestState> {
  return (await readPretestView(database.pool, learner.projectId, tick())) as unknown as PretestState;
}

/** The question the pretest opened, by target and item. */
async function question(learner: Learner): Promise<{ exerciseId: string; targetId: string; itemId: string; level: number }> {
  const view = await pretestView(learner);
  const row = (await database.pool.query<{ target_id: string; item: { itemId: string; level: number } }>('SELECT target_id, item FROM exercise_administrations WHERE id = $1', [view.currentExerciseId])).rows[0]!;
  return { exerciseId: view.currentExerciseId!, targetId: row.target_id, itemId: row.item.itemId, level: row.item.level };
}

async function choose(learner: Learner, choice: 'start' | 'next'): Promise<string> {
  const { runId, currentExerciseId } = await pretestView(learner);
  const step = choice === 'next' ? { choice, runId: runId!, afterExerciseId: currentExerciseId } : { choice, ...(runId && { restartAfter: runId }) };
  return (await choosePretest(database.pool, { ...learner, commandId: newCommandId(), ...step, now: tick() })).kind;
}

/** A study exercise as the side panel, the offer and the Tutor ask it: the target only, never a level. */
async function study(learner: Learner, targetId: string): Promise<{ itemId: string; level: number } | { preparedLevel: number; purpose: string } | { conflict: string }> {
  const outcome = await administerExercise(database.pool, { accountId: learner.accountId, projectId: learner.projectId, commandId: newCommandId(), targetId, alreadyKnown: true, now: tick() });
  if (outcome.kind === 'completed') {
    const row = (await database.pool.query<{ item: { itemId: string; level: number } }>('SELECT item FROM exercise_administrations WHERE id = $1', [(outcome.receipt.refs as { exerciseId: string }).exerciseId])).rows[0]!;
    return { itemId: row.item.itemId, level: row.item.level };
  }
  if (outcome.kind === 'accepted') {
    const row = (await database.pool.query<{ level: number; purpose: string }>('SELECT level, purpose FROM exercise_preparations WHERE work_id = $1', [outcome.queueWorkId])).rows[0]!;
    return { preparedLevel: row.level, purpose: row.purpose };
  }
  return { conflict: outcome.kind === 'conflict' ? outcome.conflictType : outcome.kind };
}

/** A pretest of the learner, started under a limit of 3 questions: concluded, or still running. */
async function pretestRun(learner: Learner, status: 'running' | 'concluded' = 'concluded'): Promise<string> {
  const runId = randomUUID();
  const at = tick();
  await database.pool.query(`INSERT INTO assessment_runs (id, project_id, kind, status, started_at, question_limit, concluded_at, conclusion_reason)
    VALUES ($1, $2, 'pretest', $3, $4, 3, $5, $6)`, [runId, learner.projectId, status, at, status === 'concluded' ? at : null, status === 'concluded' ? 'exhausted' : null]);
  return runId;
}

/** An evaluated answer on a target at a level, in a pretest run or in study (`runId` null). Returns the evidence id. */
async function answered(learner: Learner, targetId: string, level: 1 | 2 | 3, outcome: 'pass' | 'fail', runId: string | null): Promise<string> {
  const exerciseId = randomUUID();
  const item = { itemId: `answered-${exerciseId}`, knowledgeTarget: targetId, targetRevision: 1, level, difficultyBand: 'easy', estimatedDurationSeconds: 30, version: 1, status: 'validated',
    memoryMeasurement: 'none', type: 'open_short', prompt: 'Domanda', referenceAnswer: 'Una risposta.', evaluation: { criteria: [{ id: 'c1', text: 'Nomina la conseguenza.' }] } };
  await database.pool.query(`INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, shown_at, target_statement, assessment_run_id)
    VALUES ($1, $2, $3, $4::jsonb, $5, '1', $6, 'Obiettivo', $7)`, [exerciseId, learner.accountId, learner.projectId, JSON.stringify(item), targetId, tick(), runId]);
  await grade(learner, exerciseId, outcome);
  return (await database.pool.query<{ id: string }>('SELECT id FROM exercise_evidences WHERE exercise_id = $1', [exerciseId])).rows[0]!.id;
}

/** A preparation the worker gave up on. */
async function failedPreparation(learner: Learner, targetId: string, level: 1 | 2 | 3, purpose: 'study' | 'pretest_probe'): Promise<void> {
  const workId = randomUUID();
  await database.pool.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at) VALUES ($1, $2, $1, $3, 'prepare_exercise', 'failed', 1, $4, $4)`,
    [workId, learner.accountId, learner.projectId, T0]);
  await database.pool.query(`INSERT INTO exercise_preparations (work_id, project_id, target_id, target_revision, target_statement, level, roadmap_version, status, completed_at, purpose)
    VALUES ($1, $2, $3, '1', 'Obiettivo', $4, 1, 'failed', $5, $6)`, [workId, learner.projectId, targetId, level, T0, purpose]);
}

describe('PRETEST: probes orient study and never prove learning', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: false, startWorker: false });
    database = createDatabase(environment.databaseUrl, 2);
  }, 120_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  });

  it('rejects a late first start after a skip and a restart after a newer run', async () => {
    const learner = await project();
    await pool(learner);
    const start = () => ({ ...learner, commandId: newCommandId(), choice: 'start' as const, now: tick() });
    const first = start();
    await choosePretest(database.pool, { ...learner, commandId: newCommandId(), choice: 'skip', now: tick() });
    expect(await choosePretest(database.pool, first)).toMatchObject({ kind: 'conflict', conflictType: 'pretest_changed' });
    expect(await pretestView(learner)).toMatchObject({ status: 'skipped', answered: 0 });
    const restart = { ...start(), restartAfter: 'skip' };
    expect((await choosePretest(database.pool, restart)).kind).toBe('completed');
    const runId = (await pretestView(learner)).runId!;
    await stopPretest(database.pool, { ...learner, commandId: newCommandId(), runId, now: tick() });
    expect(await choosePretest(database.pool, { ...start(), restartAfter: 'skip' })).toMatchObject({ kind: 'conflict', conflictType: 'pretest_changed' });
    expect(await choosePretest(database.pool, { ...restart, restartAfter: runId })).toMatchObject({ kind: 'command_id_reused' });
    expect(await pretestView(learner)).toMatchObject({ status: 'concluded', runId });
  });

  it('only stops the run on screen, even for an old tab or a replay', async () => {
    const learner = await project();
    await pool(learner);
    await choose(learner, 'start');
    const first = (await pretestView(learner)).runId!;
    const stop = { ...learner, commandId: newCommandId(), runId: first, now: tick() };
    const original = await stopPretest(database.pool, stop);
    expect(original.kind).toBe('completed');
    await choose(learner, 'start');
    const current = await pretestView(learner);
    expect(current.status).toBe('running');
    expect(current.runId).not.toBe(first);
    expect(await stopPretest(database.pool, stop)).toEqual(original);
    expect(await stopPretest(database.pool, { ...stop, runId: current.runId! })).toMatchObject({ kind: 'command_id_reused' });
    expect(await stopPretest(database.pool, { ...stop, commandId: newCommandId() })).toMatchObject({ kind: 'conflict', conflictType: 'pretest_changed' });
    expect(await pretestView(learner)).toMatchObject({ status: 'running', runId: current.runId, answered: 0 });
  });

  it('rejects a delayed next after another answer, including a different tab of the same run', async () => {
    const learner = await project();
    await pool(learner);
    await choose(learner, 'start');
    const runId = (await pretestView(learner)).runId!;
    const first = await question(learner);
    await grade(learner, first.exerciseId, 'pass');
    const next = { ...learner, commandId: newCommandId(), choice: 'next' as const, runId, afterExerciseId: first.exerciseId, now: tick() };
    const receipt = await choosePretest(database.pool, next);
    const second = await question(learner);
    await grade(learner, second.exerciseId, 'pass');
    expect(await choosePretest(database.pool, next)).toEqual(receipt);
    expect(await choosePretest(database.pool, { ...next, commandId: newCommandId() })).toMatchObject({ kind: 'conflict', conflictType: 'pretest_changed' });
    expect(await choosePretest(database.pool, { ...next, commandId: newCommandId(), runId: randomUUID(), afterExerciseId: second.exerciseId })).toMatchObject({ kind: 'conflict', conflictType: 'pretest_changed' });
    expect(await choosePretest(database.pool, { ...next, afterExerciseId: second.exerciseId })).toMatchObject({ kind: 'command_id_reused' });
    expect(await pretestView(learner)).toMatchObject({ status: 'running', currentExerciseId: second.exerciseId, answered: 2 });
    await choose(learner, 'next');
    expect((await question(learner)).targetId).toBe('f-1');
  });

  it('withdraws a contested gap from the current proposal without rewriting the recommendation at conclusion', async () => {
    const learner = await project();
    await pool(learner);
    await choose(learner, 'start');
    const first = await question(learner);
    await grade(learner, first.exerciseId, 'fail');
    await stopPretest(database.pool, { ...learner, commandId: newCommandId(), runId: (await pretestView(learner)).runId!, now: tick() });
    const gap = { conceptId: 'basi', reason: expect.stringContaining('Ordinare i risultati') };
    expect(await pretestView(learner)).toMatchObject({ proposal: gap });
    await contestEvaluation(database.pool, { ...learner, commandId: newCommandId(), exerciseId: first.exerciseId, reason: 'Ambigua', now: tick() });
    expect(await pretestView(learner)).toMatchObject({ classifications: { 'b-3': 'unassessed' },
      proposal: { conceptId: 'basi', reason: expect.not.stringContaining('Ordinare i risultati') } });
    const events = await database.pool.query(`SELECT data->'proposal' AS proposal FROM project_events WHERE project_id = $1 AND event_type = 'pretest_concluded'`, [learner.projectId]);
    expect(events.rows).toEqual([{ proposal: gap }]);
  });

  it('climbs past passed probes without asking about the basics', async () => {
    const learner = await project();
    await pool(learner);
    const offered = await pretestView(learner);
    expect(offered.limit).toBe(4);
    expect(offered.offer.message).toContain('al massimo 4 domande brevi');

    expect(await choose(learner, 'start')).toBe('completed');
    const asked: { targetId: string; itemId: string; level: number }[] = [];
    for (const outcome of ['pass', 'pass', 'fail'] as const) {
      const open = await question(learner);
      asked.push({ targetId: open.targetId, itemId: open.itemId, level: open.level });
      await grade(learner, open.exerciseId, outcome);
      await choose(learner, 'next');
    }
    expect(asked).toEqual([
      { targetId: 'b-3', itemId: 'probe-b-3', level: 2 },
      { targetId: 'j-1', itemId: 'probe-j-1', level: 2 },
      { targetId: 'f-1', itemId: 'probe-f-1', level: 2 },
    ]);
    // Every concept was asked: the run is exhausted, not stopped by the limit.
    expect(await pretestView(learner)).toMatchObject({ status: 'concluded', conclusionReason: 'exhausted', answered: 3, limit: 4 });
  });

  it.each(['contest', 'replace', 'redo'] as const)('keeps the follow-up separate when the primary changes: %s', async (change) => {
    const learner = await project();
    await pool(learner);
    await admit(learner, 'b-1', 2, 'probe-b-1', 'pretest_probe');
    await choose(learner, 'start');
    const first = await question(learner);
    await grade(learner, first.exerciseId, 'fail');
    await choose(learner, 'next');
    const base = await question(learner);
    await grade(learner, base.exerciseId, change === 'redo' ? 'fail' : 'pass');
    if (change === 'replace') {
      await database.pool.query(`UPDATE project_roadmaps SET proposal = jsonb_set(proposal, '{targets}',
        (SELECT jsonb_agg(CASE WHEN t->>'id' = 'b-3' THEN jsonb_set(t, '{id}', '"replacement"') ELSE t END ORDER BY n)
         FROM jsonb_array_elements(proposal->'targets') WITH ORDINALITY x(t, n))) WHERE project_id = $1`, [learner.projectId]);
    }
    await choose(learner, 'next');
    expect(await pretestView(learner)).toMatchObject({ status: 'concluded', answered: 2 });
    if (change === 'redo') {
      await admit(learner, 'b-3', 2, 'second-b-3', 'pretest_probe');
      await choose(learner, 'start');
      await grade(learner, (await question(learner)).exerciseId, 'pass');
      expect(await readCoveredTargetIds(database.pool, learner.projectId, tick())).toEqual(new Set(['b-1', 'b-2', 'b-3']));
      return;
    }
    if (change === 'contest') {
      const visible = async () => (await readPretest(database.pool, { ...learner, limits: readLimits().history })).questions.map(({ exerciseId }) => exerciseId);
      expect(await visible()).toEqual([first.exerciseId, base.exerciseId]);
      expect((await contestEvaluation(database.pool, { ...learner, commandId: newCommandId(), exerciseId: first.exerciseId, reason: 'Domanda ambigua', now: tick() })).kind).toBe('completed');
      expect(await visible()).toEqual([base.exerciseId]);
      await answered(learner, 'b-1', 2, 'pass', null);
    }
    expect(await readCoveredTargetIds(database.pool, learner.projectId, tick())).toEqual(new Set(['b-1']));
  });

  it.each(['fail', 'partial'] as const)('after %s a pass on the basics orients only that objective and leaves the dependent closed', async (outcome) => {
    const learner = await project();
    await pool(learner);
    await admit(learner, 'b-1', 2, 'probe-b-1', 'pretest_probe');
    await choose(learner, 'start');
    const first = await question(learner);
    expect(first).toMatchObject({ targetId: 'b-3', itemId: 'probe-b-3' });
    await grade(learner, first.exerciseId, outcome);
    await choose(learner, 'next');
    const base = await question(learner);
    expect(base).toMatchObject({ targetId: 'b-1', itemId: 'probe-b-1', level: 2 });
    await grade(learner, base.exerciseId, 'pass');
    await choose(learner, 'next');
    expect(await pretestView(learner)).toMatchObject({ status: 'concluded', conclusionReason: 'exhausted', answered: 2,
      classifications: { 'b-3': 'needs_check', 'b-1': 'verified_l2', 'b-2': 'unassessed' },
      proposal: { conceptId: 'basi', reason: expect.stringContaining('Ordinare i risultati') } });
    const learning = await calculateProjectLearning(database.pool, learner.projectId, tick());
    expect(learning!.projections.availability.find(({ conceptId }) => conceptId === 'join')?.availability).toBe('locked');
    expect(learning!.concessions.targetLearned).toEqual([]);
    expect(await readCoveredTargetIds(database.pool, learner.projectId, tick())).toEqual(new Set(['b-1']));
    expect(await study(learner, 'b-1')).toEqual({ preparedLevel: 2, purpose: 'study' });
    expect(await study(learner, 'b-3')).toEqual({ preparedLevel: 1, purpose: 'study' });
  });

  it('without a probe it waits for one prepared for the pretest, never serving an ordinary item', async () => {
    const other = await project();
    await admit(other, 'b-3', 2, 'ordinary-b-3', 'study');
    expect(await choose(other, 'start')).toBe('accepted');
    const prepared = await database.pool.query<{ target_id: string; level: number; purpose: string; max_duration_seconds: number }>(
      "SELECT target_id, level, purpose, max_duration_seconds FROM exercise_preparations WHERE project_id = $1 AND status = 'pending'", [other.projectId]);
    expect(prepared.rows).toEqual([{ target_id: 'b-3', level: 2, purpose: 'pretest_probe', max_duration_seconds: 45 }]);
    expect((await database.pool.query('SELECT 1 FROM exercise_administrations WHERE project_id = $1', [other.projectId])).rowCount).toBe(0);
  });

  it('LEARNQA: a probe passed on a revision the roadmap replaced before the next question does not climb to the nodes after it', async () => {
    const learner = await project();
    await pool(learner);
    await choose(learner, 'start');
    const first = await question(learner);
    expect(first).toMatchObject({ targetId: 'b-3', itemId: 'probe-b-3' });
    await grade(learner, first.exerciseId, 'pass');
    // A patch revises b-3 in the approved roadmap: the pass is on revision 1, the target is now at revision 2.
    await database.pool.query(`UPDATE project_roadmaps SET proposal = jsonb_set(proposal, '{targets}', (SELECT jsonb_agg(CASE WHEN t->>'id' = 'b-3'
      THEN jsonb_set(t, '{revision}', '"2"') ELSE t END ORDER BY n) FROM jsonb_array_elements(proposal->'targets') WITH ORDINALITY x(t, n))) WHERE project_id = $1`, [learner.projectId]);
    await choose(learner, 'next');
    const asked = await database.pool.query<{ target_id: string }>('SELECT target_id FROM exercise_administrations WHERE project_id = $1 ORDER BY shown_at', [learner.projectId]);
    expect(asked.rows.map(({ target_id }) => target_id)).toEqual(['b-3']);
    expect(await pretestView(learner)).toMatchObject({ status: 'concluded', conclusionReason: 'exhausted', answered: 1 });
  });

  it('LEARNQA: a test-out shows a contested pass as excluded, never as correct, and no trial of an obsolete revision', async () => {
    const learner = await project();
    const runId = randomUUID();
    await database.pool.query(`INSERT INTO assessment_runs (id, project_id, kind, concept_id, status, started_at, concluded_at, conclusion_reason)
      VALUES ($1, $2, 'test_out', 'basi', 'concluded', $3, $3, 'exhausted')`, [runId, learner.projectId, tick()]);
    await answered(learner, 'b-1', 2, 'pass', runId);
    await answered(learner, 'b-2', 3, 'pass', runId);
    await answered(learner, 'b-3', 3, 'pass', runId);
    const exercises = (await database.pool.query<{ id: string; target_id: string }>('SELECT id, target_id FROM exercise_administrations WHERE assessment_run_id = $1', [runId])).rows;
    const exerciseOf = (targetId: string) => exercises.find(({ target_id }) => target_id === targetId)!.id;
    // The earlier pass of b-1 is contested; then a patch revises b-3.
    expect((await contestEvaluation(database.pool, { accountId: learner.accountId, projectId: learner.projectId, commandId: newCommandId(), exerciseId: exerciseOf('b-1'), reason: 'Domanda ambigua', now: tick() })).kind).toBe('completed');
    await database.pool.query(`UPDATE project_roadmaps SET proposal = jsonb_set(proposal, '{targets}', (SELECT jsonb_agg(CASE WHEN t->>'id' = 'b-3'
      THEN jsonb_set(t, '{revision}', '"2"') ELSE t END ORDER BY n) FROM jsonb_array_elements(proposal->'targets') WITH ORDINALITY x(t, n))) WHERE project_id = $1`, [learner.projectId]);
    const view = (await readTestOutView(database.pool, learner.projectId, tick())) as unknown as { targets: { targetId: string; targetRevision: string; exerciseId: string | null; outcome: string | null }[] };
    expect(view.targets.map(({ targetId, targetRevision, exerciseId, outcome }) => ({ targetId, targetRevision, exerciseId, outcome }))).toEqual([
      { targetId: 'b-1', targetRevision: '1', exerciseId: exerciseOf('b-1'), outcome: 'excluded' },
      { targetId: 'b-2', targetRevision: '1', exerciseId: exerciseOf('b-2'), outcome: 'pass' },
      { targetId: 'b-3', targetRevision: '2', exerciseId: null, outcome: null },
    ]);
  });

  it('a passed probe never makes its target learned; the concept it verified starts its targets at level 2, and a study exercise never serves a probe', async () => {
    const learner = await project();
    await pool(learner);
    await admit(learner, 'b-1', 1, 'ordinary-b-1-l1', 'study');
    await admit(learner, 'b-1', 2, 'probe-b-1', 'pretest_probe');
    await admit(learner, 'b-3', 1, 'ordinary-b-3-l1', 'study');
    await choose(learner, 'start');
    const probe = await question(learner);
    await grade(learner, probe.exerciseId, 'pass');

    const learning = await calculateProjectLearning(database.pool, learner.projectId, tick());
    expect(learning!.projections.targets.find(({ targetId }) => targetId === 'b-3')).toMatchObject({ progress: 'unseen', learnedAt: null });
    expect(learning!.concessions).toMatchObject({ targetStarted: [], targetAttempted: [], targetLearned: [] });

    // «basi» is verified: its targets start at level 2, b-3 (required 3) too, and never above it until a study pass.
    // b-1 has only a probe at level 2: the study exercise asks for an ordinary preparation instead of serving it.
    expect(await study(learner, 'b-1')).toEqual({ preparedLevel: 2, purpose: 'study' });
    expect(await study(learner, 'b-3')).toEqual({ itemId: 'ordinary-b-3', level: 2 });
  });

  it('a failed probe leaves the concept at level 1', async () => {
    const learner = await project();
    await pool(learner);
    await admit(learner, 'b-3', 1, 'ordinary-b-3-l1', 'study');
    await choose(learner, 'start');
    await grade(learner, (await question(learner)).exerciseId, 'fail');
    expect(await study(learner, 'b-3')).toEqual({ itemId: 'ordinary-b-3-l1', level: 1 });
  });

  it('a failed probe completes no attempt: the dependent stays closed until a study answer on that goal', async () => {
    const learner = await project();
    // Two of the three goals of «basi» learned in study; the third answered only in the pretest.
    await answered(learner, 'b-1', 2, 'pass', null);
    await answered(learner, 'b-2', 3, 'pass', null);
    await answered(learner, 'b-3', 2, 'fail', await pretestRun(learner));
    const join = async () => (await calculateProjectLearning(database.pool, learner.projectId, tick()))!.projections.availability.find(({ conceptId }) => conceptId === 'join')?.availability;
    expect(await join()).toBe('locked');
    await answered(learner, 'b-3', 1, 'fail', null);
    expect(await join()).toBe('available_relaxed');
  });

  it('an explicit restart prepares the probe again after its preparation failed in the earlier run, never within that run', async () => {
    const learner = await project();
    expect(await choose(learner, 'start')).toBe('accepted');
    const first = (await pretestView(learner)).runId!;
    await database.pool.query("UPDATE exercise_preparations SET status = 'failed', completed_at = $2 WHERE project_id = $1", [learner.projectId, tick()]);
    const client = await database.pool.connect();
    try {
      await settleAssessmentRunAfterPreparation(client, first, tick());
    } finally {
      client.release();
    }
    expect(await pretestView(learner)).toMatchObject({ status: 'concluded' });

    expect(await choose(learner, 'start')).toBe('accepted');
    const pending = await database.pool.query<{ target_id: string; level: number; purpose: string }>(
      "SELECT target_id, level, purpose FROM exercise_preparations WHERE project_id = $1 AND status = 'pending'", [learner.projectId]);
    expect(pending.rows).toEqual([{ target_id: 'b-3', level: 2, purpose: 'pretest_probe' }]);
  });

  it('a finished run keeps the limit it started with when the roadmap grows', async () => {
    const learner = await project();
    await pool(learner);
    await admit(learner, 'b-1', 2, 'probe-b-1', 'pretest_probe');
    await choose(learner, 'start');
    await grade(learner, (await question(learner)).exerciseId, 'fail');
    await choose(learner, 'next');
    await grade(learner, (await question(learner)).exerciseId, 'fail');
    await choose(learner, 'next');
    await database.pool.query(`UPDATE project_roadmaps SET proposal = jsonb_set(jsonb_set(proposal, '{concepts}', proposal->'concepts' || $2::jsonb), '{targets}', proposal->'targets' || $3::jsonb) WHERE project_id = $1`,
      [learner.projectId, JSON.stringify([{ id: 'viste', title: 'Viste', estimatedMinutes: 30, prerequisiteIds: [] }]),
        JSON.stringify([{ id: 'v-1', conceptId: 'viste', revision: '1', statement: 'Creare una vista', requiredLevel: 2 }])]);
    expect(await pretestView(learner)).toMatchObject({ status: 'concluded', answered: 2, limit: 4 });
  });

  it('the replacement of a retired probe is a probe again, within its 45 seconds', async () => {
    const learner = await project();
    await admit(learner, 'b-3', 2, 'probe-b-3', 'pretest_probe');
    await database.pool.query('UPDATE accounts SET tester_view_enabled = true, tester_view_active = true WHERE id = $1', [learner.accountId]);
    const retired = await retireExerciseItem(database.pool, { accountId: learner.accountId, projectId: learner.projectId, commandId: newCommandId(), itemId: 'probe-b-3', note: 'Domanda ambigua', now: tick() });
    expect(retired.kind).toBe('completed');
    const replacement = await database.pool.query<{ level: number; purpose: string; max_duration_seconds: number | null }>(
      "SELECT level, purpose, max_duration_seconds FROM exercise_preparations WHERE project_id = $1 AND replaces_item_id = 'probe-b-3'", [learner.projectId]);
    expect(replacement.rows).toEqual([{ level: 2, purpose: 'pretest_probe', max_duration_seconds: 45 }]);
  });

  it('the review plan counts only study items and study preparations', async () => {
    const learner = await project();
    await admit(learner, 'j-1', 2, 'probe-j-1', 'pretest_probe');
    await failedPreparation(learner, 'b-1', 2, 'pretest_probe');
    const candidates = await projectCandidates(database.pool, learner.projectId, tick());
    expect(candidates.find(({ targetId }) => targetId === 'j-1')).toMatchObject({ level: 2, estimatedDurationSeconds: null });
    expect(candidates.find(({ targetId }) => targetId === 'b-1')).toMatchObject({ level: 2, itemObtainable: true });
  });

  it('only a concept whose own probe passed is verified: a later study pass on another concept verifies nothing', async () => {
    const learner = await project();
    await pool(learner);
    await choose(learner, 'start');
    await grade(learner, (await question(learner)).exerciseId, 'pass');
    await choose(learner, 'next');
    await database.pool.query("UPDATE assessment_runs SET status = 'concluded', concluded_at = $2, conclusion_reason = 'stopped' WHERE project_id = $1 AND status = 'running'", [learner.projectId, tick()]);
    await answered(learner, 'j-1', 2, 'pass', null);
    expect(await readPretestVerifiedTargets(database.pool, learner.projectId, tick())).toEqual(new Set(['b-1', 'b-2', 'b-3']));
  });

  it('a study pass confirming the passed probe keeps the node verified: its sibling target stays covered and starts at level 2', async () => {
    const learner = await project();
    await pool(learner);
    await choose(learner, 'start');
    await grade(learner, (await question(learner)).exerciseId, 'pass');
    await choose(learner, 'next');
    await database.pool.query("UPDATE assessment_runs SET status = 'concluded', concluded_at = $2, conclusion_reason = 'stopped' WHERE project_id = $1 AND status = 'running'", [learner.projectId, tick()]);
    // The probe was b-3; a study pass at level 2 on b-3 now supersedes it.
    await answered(learner, 'b-3', 2, 'pass', null);
    expect(await readPretestVerifiedTargets(database.pool, learner.projectId, tick())).toEqual(new Set(['b-1', 'b-2', 'b-3']));
    expect(await readCoveredTargetIds(database.pool, learner.projectId, tick())).toContain('b-1');
    expect(await study(learner, 'b-1')).toEqual({ preparedLevel: 2, purpose: 'study' });
  });

  it('a patch that changes a passed node’s probe during the run does not ask that node again', async () => {
    const learner = await project();
    await pool(learner);
    await choose(learner, 'start');
    const first = await question(learner);
    expect(first.targetId).toBe('b-3');
    await grade(learner, first.exerciseId, 'pass');
    // A patch lowers b-3 to level 2: «basi»'s probe is now b-2, never asked.
    const proposal = (await database.pool.query<{ proposal: { targets: { id: string; requiredLevel: number }[] } }>('SELECT proposal FROM project_roadmaps WHERE project_id = $1', [learner.projectId])).rows[0]!.proposal;
    await database.pool.query('UPDATE project_roadmaps SET proposal = $2::jsonb WHERE project_id = $1', [learner.projectId,
      JSON.stringify({ ...proposal, targets: proposal.targets.map((target) => target.id === 'b-3' ? { ...target, requiredLevel: 2 } : target) })]);
    await choose(learner, 'next');
    expect((await question(learner)).targetId).toBe('j-1');
  });

  it('the tester pool compares a probe with probes only, and a study item with study items only', async () => {
    const learner = await project();
    await pool(learner);
    await admit(learner, 'b-3', 2, 'ordinary-b-3-bis', 'study');
    await database.pool.query('UPDATE accounts SET tester_view_enabled = true, tester_view_active = true WHERE id = $1', [learner.accountId]);
    const outcome = await readTesterPoolDiagnostics(database.pool, learner.accountId, learner.projectId, { minEvidence: 1, minGapPoints: 20, minRequestedOpenings: 1 });
    if (outcome.kind !== 'ok') throw new Error(outcome.kind);
    const peers = (itemId: string) => outcome.view.items.find((item) => item.itemId === itemId)!.signal!.peers.items;
    expect([peers('probe-b-3'), peers('ordinary-b-3'), peers('ordinary-b-3-bis')]).toEqual([0, 1, 1]);
  });

  it('the quality export keeps a probe answer in the item data, never as a learning attempt', async () => {
    const learner = await project();
    const destination = 'https://quality.example.test/report';
    await database.pool.query('UPDATE accounts SET birth_year = 1990 WHERE id = $1', [learner.accountId]);
    // The learner's decisions come first: a fact produced before them never leaves.
    for (const level of ['diagnostics', 'quality', 'content']) {
      await database.pool.query(`INSERT INTO telemetry_decisions (id, scope, account_id, author_account_id, level, enabled, destination, information_version, decided_at)
        VALUES ($1, 'account', $2, $2, $3, $4, $5, 'v1', $6)`, [randomUUID(), learner.accountId, level, level !== 'content', destination, tick()]);
    }
    const run = await pretestRun(learner);
    await answered(learner, 'j-1', 2, 'pass', run);
    await answered(learner, 'f-1', 2, 'fail', null);
    const report = await reserveQualityReport(database.pool, { now: tick(), destination, informationVersion: 'v1', deploymentMode: 'managed', minimumLearners: 1, readBatch: 100 });
    const records = (report!.body.records as { kind: string; pass?: number; fail?: number; attempts?: number }[]);
    expect(records.filter(({ kind }) => kind === 'exercise_outcomes').map(({ pass, fail }) => ({ pass, fail })))
      .toEqual(expect.arrayContaining([{ pass: 1, fail: 0 }, { pass: 0, fail: 1 }]));
    expect(records.filter(({ kind }) => kind === 'learning_measures').reduce((sum, { attempts }) => sum + (attempts ?? 0), 0)).toBe(1);
  });

  it('contesting a probe answer recalculates no rating, and a probe contested twice never holds the study of its target', async () => {
    const learner = await project();
    await pool(learner);
    await choose(learner, 'start');
    const probe = await question(learner);
    await grade(learner, probe.exerciseId, 'fail');
    expect((await database.pool.query('SELECT 1 FROM exercise_administrations WHERE id = $1 AND elo_prediction IS NOT NULL', [probe.exerciseId])).rowCount).toBe(1);
    expect((await contestEvaluation(database.pool, { accountId: learner.accountId, projectId: learner.projectId, commandId: newCommandId(), exerciseId: probe.exerciseId, reason: 'Domanda ambigua', now: tick() })).kind).toBe('completed');
    expect((await database.pool.query('SELECT 1 FROM elo_recalculations WHERE project_id = $1', [learner.projectId])).rowCount).toBe(0);

    // The contested probe and its replacement, contested again: the chain reaches the threshold.
    const client = await database.pool.connect();
    try {
      const retire = (itemId: string) => retireContestedItem(client, { accountId: learner.accountId, projectId: learner.projectId, commandId: newCommandId(), itemId, exerciseId: probe.exerciseId, reason: 'Ambigua', now: tick(), causedBy: newCommandId() });
      await retire('probe-j-1');
      const replacement = (await client.query<{ work_id: string }>("SELECT work_id FROM exercise_preparations WHERE project_id = $1 AND replaces_item_id = 'probe-j-1'", [learner.projectId])).rows[0]!;
      await client.query(`UPDATE exercise_preparations SET status = 'admitted', item_id = 'probe-j-1-bis', final_item = (SELECT final_item FROM exercise_preparations WHERE item_id = 'probe-j-1' AND project_id = $2), completed_at = $3 WHERE work_id = $1`,
        [replacement.work_id, learner.projectId, tick()]);
      await retire('probe-j-1-bis');
    } finally {
      client.release();
    }
    expect((await database.pool.query('SELECT 1 FROM target_reviews WHERE project_id = $1', [learner.projectId])).rowCount).toBe(0);
  });

  it('the progress reading counts no pretest answer: no faced target, no reconfirmation, no review coverage; the answer stays in history', async () => {
    const learner = await project();
    await database.pool.query('UPDATE project_roadmaps SET approved_at = $2 WHERE project_id = $1', [learner.projectId, T0]);
    // b-1 was learned on revision 0; a patch then moved it to revision 1, so it needs a reconfirmation (a review need of reason reconfirm).
    const proposal = (await database.pool.query<{ proposal: { targets: { id: string; revision: string }[] } }>('SELECT proposal FROM project_roadmaps WHERE project_id = $1', [learner.projectId])).rows[0]!.proposal;
    const previous = { ...proposal, targets: proposal.targets.map((target) => target.id === 'b-1' ? { ...target, revision: '0' } : target) };
    const learnedAt = tick();
    await database.pool.query('INSERT INTO learning_concessions (project_id, fact_type, fact_key, fact) VALUES ($1, $2, $3, $4::jsonb)', [learner.projectId, 'TargetLearned', 'b-1', JSON.stringify({
      type: 'TargetLearned', targetId: 'b-1', evidenceId: randomUUID(), targetRevision: '0', requiredLevel: 2, level: 2, answeredAt: learnedAt.toISOString(), grantedAt: learnedAt.toISOString(),
      scope: { conceptId: 'basi', targetId: 'b-1', targetRevision: '0', requiredLevel: 2 }, support: { evidenceId: randomUUID(), sequence: 1 }, ruleVersion: 'progress-v1' })]);
    const patchWork = randomUUID();
    const appliedAt = tick();
    await database.pool.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at) VALUES ($1, $2, $1, $3, 'generate_roadmap', 'completed', 1, $4, $4)`,
      [patchWork, learner.accountId, learner.projectId, appliedAt]);
    await database.pool.query(`INSERT INTO roadmap_generation_runs (work_id, project_id, context, performance_version, roadmap_version, max_restarts, cycle_id) VALUES ($1, $2, '{}'::jsonb, 1, 2, 0, $1)`,
      [patchWork, learner.projectId]);
    await database.pool.query(`INSERT INTO roadmap_patch_proposals (work_id, project_id, version, base_version, request, status, created_at, completed_at, applied_at, applied_roadmap_version, previous_roadmap)
      VALUES ($1, $2, 1, 1, 'Precisa', 'applied', $3, $3, $3, 2, $4::jsonb)`, [patchWork, learner.projectId, appliedAt, JSON.stringify(previous)]);
    // Answered only in the pretest: b-1 (a pass that would reconfirm it) and j-1; f-1 answered in study.
    const run = await pretestRun(learner);
    await answered(learner, 'b-1', 2, 'pass', run);
    await answered(learner, 'j-1', 2, 'fail', run);
    await answered(learner, 'f-1', 1, 'fail', null);

    const reading = (await readProgressReading(database.pool, { accountId: learner.accountId, projectId: learner.projectId, now: tick() }))!;
    const inProgress = reading.velocity.firstMilestone.inProgress;
    expect(inProgress.find(({ targetId }) => targetId === 'j-1')).toMatchObject({ faced: false, attempts: 0 });
    expect(inProgress.find(({ targetId }) => targetId === 'f-1')).toMatchObject({ faced: true, attempts: 1 });
    expect(reading.reviews!.coverage).toMatchObject({ needTargetIds: ['b-1'], verifiedTargetIds: [], byReason: { reconfirm: { needs: 1, verified: 0 } } });
    expect(reading.measures.find(({ id }) => id === 'reconfirmations')).toMatchObject({ value: 0 });
    // The raw answers are still there.
    expect((await database.pool.query("SELECT 1 FROM exercise_evidences WHERE project_id = $1 AND target_id IN ('b-1', 'j-1')", [learner.projectId])).rowCount).toBe(2);
  });

  it('stopped at «Quanto ti è sembrato difficile?»: the answered question holds no Tutor message in a study node, and stays in the panel to complete', async () => {
    const learner = await project();
    await pool(learner);
    await choose(learner, 'start');
    const open = await question(learner);
    // Answered; the difficulty is still to choose, so the evaluation waits for it.
    expect((await submitExerciseAnswer(database.pool, { accountId: learner.accountId, projectId: learner.projectId, commandId: newCommandId(), exerciseId: open.exerciseId,
      answer: { kind: 'answer', response: { type: 'open_short', text: 'Una risposta.' } }, validateAnswer: () => null, now: tick() })).kind).toBe('accepted');
    expect((await database.pool.query('SELECT evaluation_status, difficulty_status FROM exercise_administrations WHERE id = $1', [open.exerciseId])).rows).toEqual([{ evaluation_status: 'pending', difficulty_status: 'pending' }]);
    expect((await stopPretest(database.pool, { ...learner, commandId: newCommandId(), runId: (await pretestView(learner)).runId!, now: tick() })).kind).toBe('completed');
    const activated = await activateLearningSession(database.pool, { accountId: learner.accountId, projectId: learner.projectId, commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'basi', now: tick() });
    if (activated.kind !== 'completed') throw new Error(activated.kind);
    const sessionId = (activated.receipt.refs as { sessionId: string }).sessionId;
    const sent = await sendTutorMessage(database.pool, { accountId: learner.accountId, projectId: learner.projectId, commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Spiegami gli ordinamenti.', now: tick() });
    expect(sent).not.toMatchObject({ kind: 'conflict', conflictType: 'exercise_answer_required' });
    expect(await exerciseInFlight(database.pool, learner.projectId, sessionId)).toBe(false);
    // The answer is no abandoned question: the snapshot keeps it, so the node's panel shows it with its difficulty to choose.
    const snapshot = await readProjectSnapshot({ pool: database.pool }, learner.accountId, learner.projectId);
    expect(snapshot!.exercises!.map(({ exerciseId }) => exerciseId)).toContain(open.exerciseId);
  });

  it('a question left open by «Interrompi» holds nothing: the target can be verified, the plan and the panel ignore it, it takes no answer', async () => {
    const learner = await project();
    await pool(learner);
    await choose(learner, 'start');
    const open = await question(learner);
    expect(open.targetId).toBe('b-3');
    expect((await stopPretest(database.pool, { ...learner, commandId: newCommandId(), runId: (await pretestView(learner)).runId!, now: tick() })).kind).toBe('completed');

    // The row stays as it was: shown, unanswered.
    expect((await database.pool.query('SELECT evaluation_status, answer FROM exercise_administrations WHERE id = $1', [open.exerciseId])).rows).toEqual([{ evaluation_status: 'awaiting_answer', answer: null }]);
    // The review plan does not see b-3 as engaged.
    expect((await projectCandidates(database.pool, learner.projectId, tick())).find(({ targetId }) => targetId === 'b-3')).toMatchObject({ hasActiveExercise: false, isBeingEvaluated: false });
    // The roadmap panel is not offered the abandoned question.
    const snapshot = await readProjectSnapshot({ pool: database.pool }, learner.accountId, learner.projectId);
    expect(snapshot!.exercises!.map(({ exerciseId }) => exerciseId)).not.toContain(open.exerciseId);
    // Answering it is refused.
    const answer = await submitExerciseAnswer(database.pool, { accountId: learner.accountId, projectId: learner.projectId, commandId: newCommandId(), exerciseId: open.exerciseId,
      answer: { kind: 'answer', response: { type: 'open_short', text: 'Una risposta.' } }, validateAnswer: () => null, now: tick() });
    expect(answer).toMatchObject({ kind: 'conflict', conflictType: 'assessment_run_concluded' });
    // «Verifica questo obiettivo» on b-3 works: a test-out trial of its own, not a conflict with the abandoned one.
    const verified = await administerExercise(database.pool, { accountId: learner.accountId, projectId: learner.projectId, commandId: newCommandId(), targetId: 'b-3', testOut: true, now: tick() });
    expect(verified.kind).not.toBe('conflict');
  });

  // Last: it takes the schema back to before 0132 and forward again.
  it('the upgrade withdraws the grants of pretest answers unless a study pass supports them, settles running pretests and stores their limit', async () => {
    const learner = await project();
    const run = await pretestRun(learner);
    const pretestB1 = await answered(learner, 'b-1', 2, 'pass', run);
    const pretestJ1 = await answered(learner, 'j-1', 2, 'pass', run);
    const studyB1 = await answered(learner, 'b-1', 2, 'pass', null);
    // j-1's grant is on revision 2 and its study pass on revision 1: no support for that revision, so the grant goes.
    await answered(learner, 'j-1', 2, 'pass', null);
    const learned = (targetId: string, evidenceId: string, targetRevision = '1') => ({ targetId, targetRevision, requiredLevel: 2, evidenceId, level: 2, answeredAt: T0.toISOString(), support: { evidenceId, sequence: 1 } });
    const facts: [string, string, object][] = [
      ['TargetLearned', 'b-1', learned('b-1', pretestB1)],
      ['TargetLearned', 'j-1', learned('j-1', pretestJ1, '2')],
      ['ConceptLearned', 'basi', { conceptId: 'basi', support: { targetLearnedEvidenceIds: [pretestB1] } }],
      ['ConceptLearned', 'join', { conceptId: 'join', support: { targetLearnedEvidenceIds: [pretestJ1] } }],
      ['TargetStarted', 'b-1', { targetId: 'b-1', firstEvidenceId: studyB1 }],
      ['TargetStarted', 'j-1', { targetId: 'j-1', firstEvidenceId: pretestJ1 }],
      ['TargetAttempted', 'j-1', { targetId: 'j-1', firstEvidenceId: pretestJ1 }],
      ['AccessGranted', 'finestre', { conceptId: 'finestre' }],
    ];
    for (const [type, key, fact] of facts) {
      await database.pool.query('INSERT INTO learning_concessions (project_id, fact_type, fact_key, fact) VALUES ($1, $2, $3, $4::jsonb)', [learner.projectId, type, key, JSON.stringify(fact)]);
    }
    await database.pool.query(`INSERT INTO project_learning_cache (project_id, last_event_seq, learning) VALUES ($1, 0, '{}'::jsonb)`, [learner.projectId]);
    const running = await project();
    const runningRun = await pretestRun(running, 'running');
    // Its question is shown and unanswered: while the run runs, the Tutor waits for it.
    const shown = { itemId: `shown-${randomUUID()}`, knowledgeTarget: 'b-3', targetRevision: 1, level: 2, difficultyBand: 'easy', estimatedDurationSeconds: 30, version: 1, status: 'validated',
      memoryMeasurement: 'none', type: 'open_short', prompt: 'Domanda', referenceAnswer: 'Una risposta.', evaluation: { criteria: [{ id: 'c1', text: 'Nomina la conseguenza.' }] } };
    await database.pool.query(`INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, shown_at, target_statement, assessment_run_id)
      VALUES ($1, $2, $3, $4::jsonb, 'b-3', '1', $5, 'Obiettivo', $6)`, [randomUUID(), running.accountId, running.projectId, JSON.stringify(shown), tick(), runningRun]);
    const tutorSession = randomUUID();
    expect(await exerciseInFlight(database.pool, running.projectId, tutorSession)).toBe(true);

    const client = await database.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_ADVISORY_LOCK]);
      // A later view reads every column of the table: it is set aside while the old schema is rebuilt.
      const pool = (await client.query<{ sql: string }>("SELECT pg_get_viewdef('assessment_pool') AS sql")).rows[0]!.sql;
      await client.query('DROP VIEW assessment_pool');
      await client.query('ALTER TABLE exercise_preparations DROP COLUMN purpose');
      await client.query('ALTER TABLE assessment_runs DROP COLUMN question_limit');
      await client.query("DELETE FROM mentat_schema_migrations WHERE name = '0132_PRETEST_probes.sql'");
      expect(await applyMigrations(client, tick())).toEqual(['0132_PRETEST_probes.sql']);
      await client.query(`CREATE VIEW assessment_pool AS ${pool}`);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    const kept = (await database.pool.query<{ fact_type: string; fact_key: string; fact: { evidenceId?: string; level?: number; support?: { evidenceId?: string; targetLearnedEvidenceIds?: string[] } } }>(
      'SELECT fact_type, fact_key, fact FROM learning_concessions WHERE project_id = $1 ORDER BY fact_type, fact_key', [learner.projectId])).rows;
    expect(kept.map(({ fact_type, fact_key }) => `${fact_type}:${fact_key}`)).toEqual(['AccessGranted:finestre', 'ConceptLearned:basi', 'TargetLearned:b-1', 'TargetStarted:b-1']);
    // b-1 keeps its grant, bound to the study pass; the node milestone that cited the pretest pass cites the study pass.
    expect(kept.find(({ fact_type }) => fact_type === 'TargetLearned')!.fact).toMatchObject({ evidenceId: studyB1, level: 2, support: { evidenceId: studyB1 } });
    expect(kept.find(({ fact_type }) => fact_type === 'ConceptLearned')!.fact.support!.targetLearnedEvidenceIds).toEqual([studyB1]);
    expect((await database.pool.query('SELECT 1 FROM project_learning_cache WHERE project_id = $1', [learner.projectId])).rowCount).toBe(0);
    const runs = await database.pool.query<{ id: string; status: string; conclusion_reason: string; question_limit: number }>(
      'SELECT id, status, conclusion_reason, question_limit FROM assessment_runs WHERE id = ANY($1::uuid[]) ORDER BY started_at', [[run, runningRun]]);
    expect(runs.rows).toEqual([
      { id: run, status: 'concluded', conclusion_reason: 'exhausted', question_limit: 15 },
      { id: runningRun, status: 'concluded', conclusion_reason: 'stopped', question_limit: 15 },
    ]);
    // The stopped run's question stays as it was (no answer, no verdict), and no longer holds the Tutor.
    expect((await database.pool.query('SELECT evaluation_status, answer FROM exercise_administrations WHERE assessment_run_id = $1', [runningRun])).rows).toEqual([{ evaluation_status: 'awaiting_answer', answer: null }]);
    expect(await exerciseInFlight(database.pool, running.projectId, tutorSession)).toBe(false);
  });
});
