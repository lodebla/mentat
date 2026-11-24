// FIXR14: archiving closes the exercise clarifications too, a restart never stalls on a write refused for an archived project,
// and the work left open on projects archived before R14 is closed by migration 0059 without new facts or provider calls.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const item = {
  itemId: 'replication-lag/L2/010',
  knowledgeTarget: 'replication-lag',
  targetRevision: 1,
  memoryMeasurement: 'none',
  difficultyBand: 'intermediate',
  level: 2,
  type: 'open_short',
  prompt: 'Perché una lettura subito dopo una scrittura può restituire il dato vecchio?',
  estimatedDurationSeconds: 90,
  referenceAnswer: 'La replica letta non ha ancora ricevuto la modifica dal primary.',
  evaluation: { criteria: [{ id: 'c1', text: 'Nomina il dato vecchio' }, { id: 'c2', text: 'Nomina il ritardo della replica' }] },
  version: 1,
};

let environment: TestEnvironment;
let database: DatabaseConnection;
let cookie = '';
let client: MentatClient;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function api(): MentatClient {
  return new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
}

async function readyProject(topic: string): Promise<string> {
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Repliche', expectedCapabilities: 'Spiegare il ritardo' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  return projectId;
}

async function seedExercise(projectId: string): Promise<string> {
  const exerciseId = randomUUID();
  await database.pool.query(
    `INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, shown_at, target_statement)
     SELECT $1, account_id, id, $2::jsonb, 'replication-lag', '1', now(), 'Spiegare il replication lag' FROM projects WHERE id = $3`,
    [exerciseId, JSON.stringify(item), projectId],
  );
  return exerciseId;
}

async function openClarification(projectId: string, exerciseId: string, status: 'pending' | 'running', round = 1): Promise<string> {
  const id = randomUUID();
  await database.pool.query(
    `INSERT INTO exercise_clarifications (id, exercise_id, account_id, project_id, round, question, status, asked_at)
     SELECT $1, $2, account_id, id, $4, 'Che cosa intendi per primary?', $5, now() FROM projects WHERE id = $3`,
    [id, exerciseId, projectId, round, status],
  );
  return id;
}

async function blockedWork(projectId: string, exerciseId: string): Promise<string> {
  const id = randomUUID();
  await database.pool.query(
    `INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, exercise_id)
     SELECT $1, account_id, gen_random_uuid(), id, 'evaluate_exercise', 'blocked', 1, now(), $3 FROM projects WHERE id = $2`,
    [id, projectId, exerciseId],
  );
  return id;
}

async function factCount(projectId: string): Promise<number> {
  return Number((await database.pool.query('SELECT count(*) FROM project_events WHERE project_id = $1', [projectId])).rows[0].count);
}

async function restartAndRead(): Promise<void> {
  await environment.restart();
  client = api();
  // The API answers again: the recovery at startup never fails on an archived project.
  const listed = await authenticatedFetch(`${environment.baseUrl}/api/projects`);
  expect(listed.status).toBe(200);
}

describe('FIXR14: archived projects never stall recovery', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    database = createDatabase(environment.databaseUrl);
    client = api();
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixr14@example.test', password: 'a-long-fixr14-password', birthYear: 1990 });
  }, 120_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  }, 60_000);

  it('the confirmation counts the blocked evaluation; archiving closes the open clarification; a restart reads the API', async () => {
    const projectId = await readyProject('Chiarimento aperto');
    const exerciseId = await seedExercise(projectId);
    await blockedWork(projectId, exerciseId);
    const clarificationId = await openClarification(projectId, exerciseId, 'running');

    const impact = await client.getProjectArchiveImpact(projectId);
    expect(impact.pendingWork).toBe(1);
    expect(impact.notice).toContain('«Progetti archiviati»');

    await client.archiveProject(projectId, { commandId: newCommandId() });
    const facts = await factCount(projectId);
    const round = (await database.pool.query('SELECT status, failure_reason FROM exercise_clarifications WHERE id = $1', [clarificationId])).rows[0];
    expect(round).toEqual({ status: 'failed', failure_reason: 'project_archived' });

    // Defense in depth: a round left open on an archived project (any origin) is closed at startup without a fact.
    const late = await openClarification(projectId, exerciseId, 'running', 2);
    await restartAndRead();
    expect((await database.pool.query('SELECT status FROM exercise_clarifications WHERE id = $1', [late])).rows[0]?.status).toBe('failed');
    expect(await factCount(projectId)).toBe(facts);
  }, 180_000);

  it('migration 0059 closes the work left open on a project archived before R14: restart without errors nor provider calls', async () => {
    const projectId = await readyProject('Archiviato prima di R14');
    const exerciseId = await seedExercise(projectId);
    await client.archiveProject(projectId, { commandId: newCommandId() });
    // What F17 left open: R14 never ran on this archive.
    const running = await openClarification(projectId, exerciseId, 'running');
    const pending = await openClarification(projectId, exerciseId, 'pending', 2);
    const work = await blockedWork(projectId, exerciseId);
    await database.pool.query("UPDATE work_items SET status = 'accepted' WHERE id = $1", [work]);
    const facts = await factCount(projectId);
    const attempts = Number((await database.pool.query('SELECT count(*) FROM provider_attempts')).rows[0].count);

    await database.pool.query(await readFile(new URL('../packages/db/migrations/0059_FIXR14_close_archived_work.sql', import.meta.url), 'utf8'));
    const rounds = await database.pool.query<{ status: string }>('SELECT status FROM exercise_clarifications WHERE id = ANY($1::uuid[])', [[running, pending]]);
    expect(rounds.rows.map(({ status }) => status)).toEqual(['failed', 'failed']);
    expect((await database.pool.query('SELECT status, outcome FROM work_items WHERE id = $1', [work])).rows[0]).toEqual({ status: 'failed', outcome: { status: 'discarded', reason: 'project_archived' } });

    await restartAndRead();
    // An absence: the worker's dispatch pass runs every 5 s on the real clock, so one full pass is awaited before counting.
    await delay(6_000);
    expect(Number((await database.pool.query('SELECT count(*) FROM provider_attempts')).rows[0].count)).toBe(attempts);
    expect(await factCount(projectId)).toBe(facts);
  }, 180_000);
});
