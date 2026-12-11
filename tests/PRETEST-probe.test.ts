// PRETEST at the database boundary: the pretest asks one probe per concept (its target with the highest required level), climbs only past
// a passed probe, serves only items prepared as probes, and its answers are hints: they orient the concept, never make a target learned
// nor raise the study ladder above level 2. The pool and the evaluations are written as rows (no worker, no model); the pretest commands
// and the administrations are the real ones.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { administerExercise, calculateProjectLearning, choosePretest, createDatabase, readPretestView, type DatabaseConnection } from '../packages/db/src/index';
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
  await database.pool.query(`UPDATE exercise_administrations SET evaluation_status = 'evaluated', answer = '{"kind":"answer"}'::jsonb, answered_at = $2, answer_event_id = $3 WHERE id = $1`,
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

interface PretestState { status: string; limit: number; answered: number; conclusionReason: string | null; currentExerciseId: string | null; offer: { message: string } }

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
  return (await choosePretest(database.pool, { accountId: learner.accountId, projectId: learner.projectId, commandId: newCommandId(), choice, now: tick() })).kind;
}

/** A study exercise as the side panel, the offer and the Tutor ask it: the target only, never a level. */
async function study(learner: Learner, targetId: string): Promise<{ itemId: string; level: number } | { preparedLevel: number; purpose: string } | { conflict: string }> {
  const outcome = await administerExercise(database.pool, { accountId: learner.accountId, projectId: learner.projectId, commandId: newCommandId(), targetId, now: tick() });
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

describe('PRETEST: one probe per concept, a hint and never a proof', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: false, startWorker: false });
    database = createDatabase(environment.databaseUrl, 2);
  }, 120_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  });

  it('asks each concept with targets once, on its probe, climbing past passed probes: at most as many questions as those concepts', async () => {
    const learner = await project();
    await pool(learner);
    const offered = await pretestView(learner);
    expect(offered.limit).toBe(3);
    expect(offered.offer.message).toContain('al massimo 3 domande brevi');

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
    expect(await pretestView(learner)).toMatchObject({ status: 'concluded', conclusionReason: 'exhausted', answered: 3, limit: 3 });
  });

  it('stops past a failed prerequisite, and never serves an ordinary item: without a probe it waits for one prepared for the pretest', async () => {
    const learner = await project();
    await pool(learner);
    await choose(learner, 'start');
    const first = await question(learner);
    expect(first).toMatchObject({ targetId: 'b-3', itemId: 'probe-b-3' });
    await grade(learner, first.exerciseId, 'fail');
    await choose(learner, 'next');
    expect(await pretestView(learner)).toMatchObject({ status: 'concluded', conclusionReason: 'exhausted', answered: 1 });

    // A second learner with only ordinary items: the pretest asks for a probe preparation instead of serving one of them.
    const other = await project();
    await admit(other, 'b-3', 2, 'ordinary-b-3', 'study');
    expect(await choose(other, 'start')).toBe('accepted');
    const prepared = await database.pool.query<{ target_id: string; level: number; purpose: string; max_duration_seconds: number }>(
      "SELECT target_id, level, purpose, max_duration_seconds FROM exercise_preparations WHERE project_id = $1 AND status = 'pending'", [other.projectId]);
    expect(prepared.rows).toEqual([{ target_id: 'b-3', level: 2, purpose: 'pretest_probe', max_duration_seconds: 45 }]);
    expect((await database.pool.query('SELECT 1 FROM exercise_administrations WHERE project_id = $1', [other.projectId])).rowCount).toBe(0);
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
    expect(learning!.projections.targets.find(({ targetId }) => targetId === 'b-3')).toMatchObject({ progress: 'learning', learnedAt: null });
    expect(learning!.concessions.targetLearned).toEqual([]);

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
});
