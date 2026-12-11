// LADDER at the database boundary: `administerExercise` chooses the level of a study exercise from the target's valid passes of any
// origin (one level above the highest, up to the required level) and never serves again an item whose latest valid evidence is a pass.
// The pool and the evaluations are written as rows (no worker, no model): the administrations are the real ones.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { administerExercise, createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { newCommandId } from '../packages/sdk/src/index';
import { createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const T0 = new Date('2026-12-01T09:00:00.000Z');
let environment: TestEnvironment;
let database: DatabaseConnection;
let clock = T0.getTime();
const tick = () => new Date(clock += 60_000);

interface Learner { accountId: string; projectId: string }

/** A learner's project with an approved roadmap: node «joins» with `t3` (required level 3) and `t2` (required level 2). */
async function project(): Promise<Learner> {
  const accountId = randomUUID();
  const projectId = randomUUID();
  await database.pool.query('INSERT INTO accounts (id, email, password_hash, created_at) VALUES ($1, $2, $3, $4)', [accountId, `${accountId}@example.test`, 'not-a-hash', T0]);
  await database.pool.query("INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1, $2, 'Join', 'ready', $3, $3)", [projectId, accountId, T0]);
  await database.pool.query(`INSERT INTO project_roadmaps (project_id, version, status, proposal, performance_version) VALUES ($1, 1, 'approved', $2::jsonb, 1)`, [projectId, JSON.stringify({
    version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
    targets: [
      { id: 't3', conceptId: 'joins', revision: '1', statement: 'Progettare una join', requiredLevel: 3 },
      { id: 't2', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
    ],
    performances: [],
  })]);
  return { accountId, projectId };
}

/** An admitted item of the pool: closed at level 1, open at levels 2 and 3. */
async function admit(learner: Learner, targetId: string, level: 1 | 2 | 3, itemId: string): Promise<void> {
  const common = { itemId, knowledgeTarget: targetId, targetRevision: 1, level, difficultyBand: 'intermediate', estimatedDurationSeconds: 45, version: 1, status: 'validated', prompt: `Domanda ${itemId}` };
  const item = level === 1
    ? { ...common, memoryMeasurement: 'none', type: 'multiple_choice', options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }] }
    : { ...common, memoryMeasurement: 'none', type: 'open_short', referenceAnswer: 'Una risposta.', evaluation: { criteria: [{ id: 'c1', text: 'Nomina la join.' }, { id: 'c2', text: 'Dice perché.' }] } };
  const workId = randomUUID();
  await database.pool.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at) VALUES ($1, $2, $1, $3, 'prepare_exercise', 'completed', 1, $4, $4)`,
    [workId, learner.accountId, learner.projectId, T0]);
  await database.pool.query(`INSERT INTO exercise_preparations (work_id, project_id, target_id, target_revision, target_statement, level, roadmap_version, status, item_id, final_item, completed_at)
    VALUES ($1, $2, $3, '1', 'Obiettivo', $4, 1, 'admitted', $5, $6::jsonb, $7)`, [workId, learner.projectId, targetId, level, itemId, JSON.stringify(item), T0]);
}

type Served = { exerciseId: string; itemId: string; level: number } | { preparedLevel: number } | { conflict: string };

/**
 * A study exercise as the side panel and the Tutor ask it: the target only, never a level. The test process calls the database layer
 * without the harness's coverage switch: the learner's «Lo so già» stands in for coverage (TAUGHT), which this file does not test.
 */
async function study(learner: Learner, targetId: string, extra: { assessmentRunId?: string; level?: 1 | 2 | 3 } = {}): Promise<Served> {
  const outcome = await administerExercise(database.pool, { accountId: learner.accountId, projectId: learner.projectId, commandId: newCommandId(), targetId, now: tick(), alreadyKnown: true, ...extra });
  if (outcome.kind === 'completed') {
    const exerciseId = (outcome.receipt.refs as { exerciseId: string }).exerciseId;
    const row = (await database.pool.query<{ item: { itemId: string; level: number } }>('SELECT item FROM exercise_administrations WHERE id = $1', [exerciseId])).rows[0]!;
    return { exerciseId, itemId: row.item.itemId, level: row.item.level };
  }
  if (outcome.kind === 'accepted') {
    const level = (await database.pool.query<{ level: number }>('SELECT level FROM exercise_preparations WHERE work_id = $1', [outcome.queueWorkId])).rows[0]!.level;
    return { preparedLevel: level };
  }
  return { conflict: outcome.kind === 'conflict' ? outcome.conflictType : outcome.kind };
}

/** The evaluation of an administered exercise, as the worker records it. */
async function grade(learner: Learner, served: Served, outcome: 'pass' | 'partial' | 'fail'): Promise<void> {
  if (!('exerciseId' in served)) throw new Error(`Nothing was administered: ${JSON.stringify(served)}`);
  const answeredAt = tick();
  await database.pool.query(`UPDATE exercise_administrations SET evaluation_status = 'evaluated', answer = '{"kind":"answer"}'::jsonb, answered_at = $2, answer_event_id = $3 WHERE id = $1`,
    [served.exerciseId, answeredAt, randomUUID()]);
  const workId = randomUUID();
  const runId = randomUUID();
  await database.pool.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at) VALUES ($1, $2, $1, $3, 'evaluate_exercise', 'completed', 1, $4, $4)`,
    [workId, learner.accountId, learner.projectId, answeredAt]);
  await database.pool.query(`INSERT INTO exercise_evaluation_runs (id, exercise_id, work_id, cycle_number, status, created_at, closed_at) VALUES ($1, $2, $3, 1, 'evaluated', $4, $4)`,
    [runId, served.exerciseId, workId, answeredAt]);
  const target = (await database.pool.query<{ target_id: string }>('SELECT target_id FROM exercise_administrations WHERE id = $1', [served.exerciseId])).rows[0]!.target_id;
  await database.pool.query(`INSERT INTO exercise_evidences (id, exercise_id, evaluation_run_id, account_id, project_id, target_id, target_revision, outcome, criteria, detail, answered_at, engine_version, policy_version, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, 1, $7, '[]'::jsonb, '{}'::jsonb, $8, 'engine', 'policy', $8)`, [randomUUID(), served.exerciseId, runId, learner.accountId, learner.projectId, target, outcome, answeredAt]);
}

/** A pretest question on `targetId`, asked at level 2 by the pretest's own flow, and its evaluation. */
async function pretest(learner: Learner, targetId: string, outcome: 'pass' | 'fail'): Promise<Served> {
  const runId = randomUUID();
  await database.pool.query("INSERT INTO assessment_runs (id, project_id, kind, status, started_at) VALUES ($1, $2, 'pretest', 'running', $3)", [runId, learner.projectId, tick()]);
  const served = await study(learner, targetId, { assessmentRunId: runId, level: 2 });
  await grade(learner, served, outcome);
  await database.pool.query("UPDATE assessment_runs SET status = 'concluded', concluded_at = $2, conclusion_reason = 'exhausted' WHERE id = $1", [runId, tick()]);
  return served;
}

describe('LADDER: the code chooses the level of a study exercise; a passed item does not come back', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: false, startWorker: false });
    database = createDatabase(environment.databaseUrl, 2);
  }, 120_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  });

  it('starts at level 1, climbs one level per pass up to the required level, and never goes down after a non-pass', async () => {
    const learner = await project();
    for (const [level, itemId] of [[1, 'l1'], [2, 'l2'], [3, 'l3-a'], [3, 'l3-b'], [3, 'l3-c']] as const) await admit(learner, 't3', level, itemId);

    const first = await study(learner, 't3');
    expect(first).toMatchObject({ level: 1, itemId: 'l1' });
    await grade(learner, first, 'pass');
    const second = await study(learner, 't3');
    expect(second).toMatchObject({ level: 2, itemId: 'l2' });
    await grade(learner, second, 'pass');
    const third = await study(learner, 't3');
    expect(third).toMatchObject({ level: 3 });
    await grade(learner, third, 'fail');
    // A non-pass keeps the level.
    const fourth = await study(learner, 't3');
    expect(fourth).toMatchObject({ level: 3 });
    await grade(learner, fourth, 'pass');
    // Passed at the required level: more practice stays there, on an item that was not passed.
    const fifth = await study(learner, 't3');
    expect(fifth).toMatchObject({ level: 3 });
    expect([first, second, fourth].map((served) => 'itemId' in served && served.itemId)).not.toContain('itemId' in fifth && fifth.itemId);
  });

  it('a target required at level 2 stays at level 2 after a pass there', async () => {
    const learner = await project();
    for (const [level, itemId] of [[1, 'l1'], [2, 'l2-a'], [2, 'l2-b']] as const) await admit(learner, 't2', level, itemId);
    await grade(learner, await study(learner, 't2'), 'pass');
    const atRequired = await study(learner, 't2');
    expect(atRequired).toMatchObject({ level: 2 });
    await grade(learner, atRequired, 'pass');
    expect(await study(learner, 't2')).toMatchObject({ level: 2 });
  });

  it('starts above a pretest pass at level 2: level 3 when required, else level 2 on a new item; the passed pretest item never returns', async () => {
    const learner = await project();
    await admit(learner, 't3', 2, 'pre-t3');
    await admit(learner, 't3', 3, 'l3');
    await admit(learner, 't2', 2, 'pre-t2');
    await pretest(learner, 't3', 'pass');
    expect(await pretest(learner, 't2', 'pass')).toMatchObject({ itemId: 'pre-t2', level: 2 });

    expect(await study(learner, 't3')).toMatchObject({ level: 3, itemId: 'l3' });
    // Level 2 for t2, whose only item at that level is the one the pretest passed: the interactive preparation prepares one at that level.
    expect(await study(learner, 't2')).toEqual({ preparedLevel: 2 });
  });

  it('a pretest item answered wrongly can come back as a study exercise', async () => {
    const learner = await project();
    await admit(learner, 't2', 1, 'l1');
    await admit(learner, 't2', 2, 'pre-failed');
    await pretest(learner, 't2', 'fail');
    // The failed pretest answer does not raise the ladder: the first study exercise is at level 1.
    const first = await study(learner, 't2');
    expect(first).toMatchObject({ level: 1, itemId: 'l1' });
    await grade(learner, first, 'pass');
    expect(await study(learner, 't2')).toMatchObject({ level: 2, itemId: 'pre-failed' });
  });
});
