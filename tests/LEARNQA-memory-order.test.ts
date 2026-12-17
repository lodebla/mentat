// LEARNQA at the database boundary: FSRS replays two answers given at the same instant in the order the learner gave them (their answer
// events), not in the order their evaluations completed. The answers, their events and their evaluations are written as rows (no worker,
// no model); the observations are the ones the evaluation commit reconstructs memory from.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getInitialMemorySchedulerPolicy, reconstructMemory } from '../packages/engine/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { readMemoryObservations } from '../packages/db/src/learning-progress';
import { createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const T0 = new Date('2026-12-01T09:00:00.000Z');
const ANSWERED_AT = new Date('2026-12-03T09:00:00.000Z');
let environment: TestEnvironment;
let database: DatabaseConnection;

type Rating = 'again' | 'good';

/**
 * A project whose learner answers two recall items of t1 at the same stored instant, `answers` in the order given; `grading` is the
 * order the evaluations complete in (indexes into `answers`).
 */
async function project(answers: readonly Rating[], grading: readonly number[]): Promise<string> {
  const accountId = randomUUID();
  const projectId = randomUUID();
  await database.pool.query('INSERT INTO accounts (id, email, password_hash, created_at) VALUES ($1, $2, $3, $4)', [accountId, `${accountId}@example.test`, 'not-a-hash', T0]);
  await database.pool.query("INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1, $2, 'SQL', 'ready', $3, $3)", [projectId, accountId, T0]);
  let seq = 0;
  const exercises: string[] = [];
  for (const [index] of answers.entries()) {
    const exerciseId = randomUUID();
    const eventId = randomUUID();
    const item = { itemId: `recall-${index}`, knowledgeTarget: 't1', targetRevision: 1, level: 2, difficultyBand: 'easy', estimatedDurationSeconds: 30, version: 1,
      status: 'validated', memoryMeasurement: 'recall', type: 'completion', prompt: 'Quale join conserva le righe di sinistra?', ordered: true,
      spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }] };
    await database.pool.query(`INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, shown_at, target_statement)
      VALUES ($1, $2, $3, $4::jsonb, 't1', '1', $5, 'Obiettivo')`, [exerciseId, accountId, projectId, JSON.stringify(item), T0]);
    await database.pool.query(`INSERT INTO project_events (project_id, seq, event_id, event_type, occurred_at, caused_by, refs, data)
      VALUES ($1, $2, $3, 'exercise_answer_submitted', $4, $5, $6::jsonb, '{}'::jsonb)`, [projectId, ++seq, eventId, ANSWERED_AT, randomUUID(), JSON.stringify({ projectId, exerciseId })]);
    await database.pool.query(`UPDATE exercise_administrations SET evaluation_status = 'evaluated', answer = '{"kind":"answer"}'::jsonb, answered_at = $2, answer_event_id = $3 WHERE id = $1`,
      [exerciseId, ANSWERED_AT, eventId]);
    exercises.push(exerciseId);
  }
  for (const index of grading) {
    const exerciseId = exercises[index]!;
    const good = answers[index] === 'good';
    const workId = randomUUID();
    const runId = randomUUID();
    await database.pool.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, completed_seq, accepted_at, completed_at)
      VALUES ($1, $2, $1, $3, 'evaluate_exercise', 'completed', 1, $4, $5, $5)`, [workId, accountId, projectId, ++seq, ANSWERED_AT]);
    await database.pool.query(`INSERT INTO exercise_evaluation_runs (id, exercise_id, work_id, cycle_number, status, created_at, closed_at) VALUES ($1, $2, $3, 1, 'evaluated', $4, $4)`,
      [runId, exerciseId, workId, ANSWERED_AT]);
    await database.pool.query(`INSERT INTO exercise_evidences (id, exercise_id, evaluation_run_id, account_id, project_id, target_id, target_revision, outcome, criteria, detail,
        answered_at, engine_version, policy_version, created_at, recall_outcome, fsrs_rating)
      VALUES ($1, $2, $3, $4, $5, 't1', 1, $6, '[]'::jsonb, '{}'::jsonb, $7, 'engine', 'policy', $7, $8, $9)`,
      [randomUUID(), exerciseId, runId, accountId, projectId, good ? 'pass' : 'fail', ANSWERED_AT, good ? 'success' : 'failure', good ? 3 : 1]);
  }
  return projectId;
}

async function memoryOf(projectId: string) {
  const { memory } = await reconstructMemory({ targetId: 't1', targetRevision: '1', observations: await readMemoryObservations(database.pool, projectId) }, await getInitialMemorySchedulerPolicy());
  // The evidence ids differ between projects, and the card repeats the fields compared here.
  return Object.fromEntries(Object.entries(memory).filter(([key]) => key !== 'supportEvidenceIds' && key !== 'card'));
}

describe('LEARNQA: memory replays answers in the order the learner gave them', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: false, startWorker: false });
    database = createDatabase(environment.databaseUrl, 2);
  }, 120_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  });

  it('an earlier Again graded after a later Good at the same instant gives the memory of the answers in submission order', async () => {
    const reversed = await memoryOf(await project(['again', 'good'], [1, 0]));
    const inOrder = await memoryOf(await project(['again', 'good'], [0, 1]));
    const otherWay = await memoryOf(await project(['good', 'again'], [0, 1]));
    expect(reversed.status).toBe('scheduled');
    expect(reversed).toEqual(inOrder);
    // The two orders give two memories: the grading order would have given the other one.
    expect(otherWay).not.toEqual(inOrder);
  });
});
