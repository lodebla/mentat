import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let owner: MentatClient;
let ownerCookie = '';
let ownerAccountId = '';

function baseUrl(): string {
  if (!environment.baseUrl) throw new Error('The test web server is not running.');
  return environment.baseUrl;
}

function clientWithCookie(cookie: string): MentatClient {
  return new MentatClient({
    baseUrl: baseUrl(),
    fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      headers.set('cookie', cookie);
      return fetch(input, { ...init, headers });
    },
  });
}

async function insertSessionFacts(input: {
  readonly projectId: string;
  readonly otherProjectId: string;
  readonly sessionId: string;
  readonly exerciseId: string;
  readonly responseText: string;
  readonly linkViaCause: boolean;
}): Promise<string> {
  const database = createDatabase(environment.databaseUrl);
  const now = environment.clock.now();
  const evidenceId = randomUUID();
  try {
    const client = await database.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO exercise_administrations
           (id, account_id, project_id, item, target_id, target_revision, shown_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, 1, $6)`,
        [input.exerciseId, ownerAccountId, input.projectId, JSON.stringify({ itemId: 'erasure-fixture', knowledgeTarget: 'erasure-fixture', targetRevision: '1',
          type: 'open_short', level: 2, memoryMeasurement: 'none', difficultyBand: 'intermediate', prompt: 'Spiega il comportamento.',
          referenceAnswer: 'Risposta di riferimento.', evaluation: { criteria: [{ id: 'c1', text: 'Indica la causa.' }, { id: 'c2', text: 'Indica l’effetto.' }] },
          estimatedDurationSeconds: 30, version: 1, status: 'validated' }), 'erasure-fixture', now],
      );

      const sessionEvents = await client.query<{ seq: number }>(
        'SELECT COALESCE(max(seq), 0)::int + 1 AS seq FROM project_events WHERE project_id = $1',
        [input.projectId],
      );
      const sessionSeq = sessionEvents.rows[0]?.seq ?? 1;
      const commandId = newCommandId();
      const sessionEventId = randomUUID();
      const workId = randomUUID();
      const evaluationRunId = randomUUID();
      await client.query(
        `INSERT INTO work_items
           (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, exercise_id)
         VALUES ($1, $2, $3, $4, 'evaluate_exercise', 'completed', 1, $5, $6)`,
        [workId, ownerAccountId, commandId, input.projectId, now, input.exerciseId],
      );
      await client.query(
        `INSERT INTO exercise_evaluation_runs (id, exercise_id, work_id, cycle_number, status, created_at, closed_at)
         VALUES ($1, $2, $3, 1, 'evaluated', $4, $4)`,
        [evaluationRunId, input.exerciseId, workId, now],
      );
      await client.query(
        'UPDATE work_items SET cycle_id = $2, completed_seq = 1, completed_at = $3 WHERE id = $1',
        [workId, evaluationRunId, now],
      );
      await client.query(
        `INSERT INTO exercise_evidences
           (id, exercise_id, evaluation_run_id, account_id, project_id, target_id, target_revision, outcome,
            criteria, detail, engine_version, policy_version, answered_at, created_at)
         VALUES ($1, $2, $3, $4, $5, 'erasure-fixture', 1, 'pass', '[]'::jsonb, '{}'::jsonb, 'fixture', 'fixture', $6, $6)`,
        [evidenceId, input.exerciseId, evaluationRunId, ownerAccountId, input.projectId, now],
      );
      await client.query(
        `INSERT INTO exercise_clarifications (id, exercise_id, account_id, project_id, round, question, status, explanation, asked_at, explained_at)
         VALUES ($1, $2, $3, $4, 1, $5, 'explained', 'Spiegazione del testo.', $6, $6)`,
        [randomUUID(), input.exerciseId, ownerAccountId, input.projectId, `Domanda ${input.responseText}`, now],
      );
      const sessionView = {
        exerciseId: input.exerciseId,
        projectId: input.projectId,
        targetId: 'erasure-fixture',
        targetRevision: '1',
        version: 1,
        answer: { kind: 'answer', response: { type: 'open_short', text: input.responseText } },
        answeredAt: now.toISOString(),
        workId,
        evaluationRunId,
        phase: 'difficulty_pending',
        difficulty: { status: 'pending' },
      };
      await client.query(
        `INSERT INTO project_events
           (project_id, seq, event_id, schema_version, session_id, event_type, occurred_at, caused_by, refs, data)
         VALUES ($1, $2, $3, 1, $4, 'exercise_answer_submitted', $5, $6, $7::jsonb, $8::jsonb)`,
        [input.projectId, sessionSeq, sessionEventId, input.sessionId, now, commandId, JSON.stringify({ exerciseId: input.exerciseId, workId, evaluationRunId }), JSON.stringify(sessionView)],
      );

      const linkedEvents = await client.query<{ seq: number }>(
        'SELECT COALESCE(max(seq), 0)::int + 1 AS seq FROM project_events WHERE project_id = $1',
        [input.otherProjectId],
      );
      const linkedSeq = linkedEvents.rows[0]?.seq ?? 1;
      const otherProject = await client.query<{
        id: string;
        topic: string;
        goal: Record<string, string> | null;
        status: string;
        created_at: Date;
        updated_at: Date;
      }>('SELECT id, topic, goal, status, created_at, updated_at FROM projects WHERE id = $1', [input.otherProjectId]);
      const project = otherProject.rows[0];
      if (!project) throw new Error('The linked project fixture is missing.');
      const projectView = {
        projectId: project.id,
        topic: project.topic,
        goal: project.goal,
        status: project.status,
        asOfSeq: linkedSeq,
        createdAt: project.created_at.toISOString(),
        updatedAt: project.updated_at.toISOString(),
      };
      await client.query(
        `INSERT INTO project_events
           (project_id, seq, event_id, schema_version, event_type, occurred_at, caused_by, refs, data)
         VALUES ($1, $2, $3, 1, 'project_created', $4, $5, $6::jsonb, $7::jsonb)`,
        [input.otherProjectId, linkedSeq, randomUUID(), now, input.linkViaCause ? commandId : null, JSON.stringify({ projectId: input.otherProjectId, evidenceId }), JSON.stringify(projectView)],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    return evidenceId;
  } finally {
    await database.pool.end();
  }
}

async function eraseAndReadStream(
  projectId: string,
  after: number,
  eventType = 'session_support_deleted',
): Promise<string> {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl()}/api/projects/${projectId}/events?after=${after}`, {
    headers: { cookie: ownerCookie },
    signal: controller.signal,
  });
  if (!response.ok || !response.body) throw new Error(`Could not subscribe to project events: ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let output = '';
  // Bound the test if the endpoint's 500 ms event poll never delivers the marker.
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    while (!output.includes(`event: ${eventType}`)) {
      const next = await reader.read();
      if (next.done) break;
      output += decoder.decode(next.value);
    }
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
  return output;
}

describe('targeted erasure CLI', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: false });
    const login = await fetch(`${baseUrl()}/api/auth/bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: await createBootstrapCode(environment),
        email: 'erase-owner@example.test',
        password: 'a-long-erasure-owner-password',
        birthYear: 1990,
      }),
    });
    if (!login.ok) throw new Error(`Could not create the erasure test owner: ${login.status}`);
    ownerCookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    ownerAccountId = (await login.json() as { accountId: string }).accountId;
    owner = clientWithCookie(ownerCookie);
  }, 90_000);

  afterAll(async () => {
    await environment?.close();
  }, 30_000);

  it('erases a project by ID, retains account access, hides it from every owner, and invalidates queued work', async () => {
    const secretTopic = 'erase-topic-private-content-441';
    const secretGoal = 'erase-goal-private-content-772';
    const createCommandId = newCommandId();
    const projectGoal = { expectedKnowledge: secretGoal, expectedCapabilities: 'Erase a project without account deletion.' };
    const created = await owner.createProject({
      commandId: createCommandId,
      topic: secretTopic,
      goal: projectGoal,
    });
    expect(await owner.getProject(created.projectId)).toMatchObject({ projectId: created.projectId, topic: secretTopic });
    const linked = await owner.createProject({
      commandId: newCommandId(),
      topic: 'Project erase surviving fact',
      goal: { expectedKnowledge: 'Keep the other project.', expectedCapabilities: 'Remove deleted support.' },
    });
    const exerciseId = randomUUID();
    const sessionId = randomUUID();
    const evidenceId = await insertSessionFacts({
      projectId: created.projectId,
      otherProjectId: linked.projectId,
      sessionId,
      exerciseId,
      responseText: 'project-erase-session-secret-881',
      linkViaCause: true,
    });
    const linkedBefore = await owner.getProjectEventHistory(linked.projectId);
    const linkedCursor = linkedBefore.events.at(-1)?.seq ?? 0;

    const secondAccount = await owner.createAccount({
      email: 'erase-other@example.test',
      password: 'a-long-erasure-other-password',
      birthYear: 1995,
    });
    const otherLogin = await fetch(`${baseUrl()}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: secondAccount.email, password: 'a-long-erasure-other-password' }),
    });
    expect(otherLogin.status, environment.logs).toBe(200);
    const otherCookie = otherLogin.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    const other = clientWithCookie(otherCookie);
    await expect(other.getProject(created.projectId)).rejects.toMatchObject({ status: 404 });

    const output = await environment.runCli(['erase', '--project', created.projectId]);
    expect(output).toBe('Project erased.');
    expect(output).not.toContain(secretTopic);
    expect(output).not.toContain(secretGoal);
    expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session already erased.');
    await expect(owner.createProject({
      commandId: createCommandId,
      topic: secretTopic,
      goal: projectGoal,
    })).rejects.toMatchObject({ status: 409, code: 'command_id_reused' });

    await expect(owner.getProject(created.projectId)).rejects.toMatchObject({ status: 404 });
    await expect(other.getProject(created.projectId)).rejects.toMatchObject({ status: 404 });
    expect((await owner.listProjects()).map(({ projectId }) => projectId)).toEqual([linked.projectId]);
    expect((await owner.getProject(linked.projectId)).projectId).toBe(linked.projectId);
    const linkedAfter = await owner.getProjectEventHistory(linked.projectId);
    const supportedFact = linkedAfter.events.find((event) => event.type === 'project_created' && event.refs.evidenceId);
    expect(supportedFact).toMatchObject({ supportDeletionNote: 'supporto cancellato su richiesta' });
    expect(supportedFact?.causedBy).toBeUndefined();
    expect(supportedFact?.refs.evidenceId).not.toBe(evidenceId);
    expect(await eraseAndReadStream(linked.projectId, linkedCursor, 'project_support_deleted'))
      .toContain('supporto cancellato su richiesta');
    expect((await owner.getSession()).accountId).toBe(ownerAccountId);
    expect((await fetch(`${baseUrl()}/api/projects/${created.projectId}/events/history`, { headers: { cookie: ownerCookie } })).status).toBe(404);
    expect((await fetch(`${baseUrl()}/api/projects/${created.projectId}/events?after=1`, { headers: { cookie: ownerCookie } })).status).toBe(404);

    await environment.startWorker();
    expect((await owner.getProject(linked.projectId)).projectId).toBe(linked.projectId);
    await expect(owner.getProject(created.projectId)).rejects.toMatchObject({ status: 404 });
  }, 90_000);

  it('erases session contents, scrubs linked records, preserves supported facts with an annotation, and publishes the erasure', async () => {
    const target = await owner.createProject({
      commandId: newCommandId(),
      topic: 'Session erasure source',
      goal: { expectedKnowledge: 'Remove a session.', expectedCapabilities: 'Keep the containing project.' },
    });
    const linked = await owner.createProject({
      commandId: newCommandId(),
      topic: 'Surviving supported fact',
      goal: { expectedKnowledge: 'Keep historical access.', expectedCapabilities: 'Annotate removed support.' },
    });
    const exerciseId = randomUUID();
    const sessionId = randomUUID();
    const responseText = 'session-response-secret-993';
    const evidenceId = await insertSessionFacts({
      projectId: target.projectId,
      otherProjectId: linked.projectId,
      sessionId,
      exerciseId,
      responseText,
      linkViaCause: false,
    });
    const sourceBefore = await owner.getProjectEventHistory(target.projectId);
    const linkedBefore = await owner.getProjectEventHistory(linked.projectId);
    const sourceCursor = sourceBefore.events.at(-1)?.seq ?? 0;
    expect(JSON.stringify(sourceBefore)).toContain(responseText);
    expect(linkedBefore.events.at(-1)?.refs).toHaveProperty('evidenceId', evidenceId);

    const output = await environment.runCli(['erase', '--session', sessionId]);
    expect(output).toBe('Session erased.');
    expect(output).not.toContain(responseText);
    expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session already erased.');

    expect(await owner.getProject(target.projectId)).toMatchObject({ projectId: target.projectId });
    await expect(owner.getExercise(target.projectId, exerciseId)).rejects.toMatchObject({ status: 404 });
    const database = createDatabase(environment.databaseUrl);
    try {
      expect((await database.pool.query('SELECT 1 FROM exercise_clarifications WHERE exercise_id = $1', [exerciseId])).rowCount).toBe(0);
    } finally {
      await database.pool.end();
    }
    const sourceAfter = await owner.getProjectEventHistory(target.projectId);
    const erasedFact = sourceAfter.events.find((event) => event.type === 'session_support_deleted');
    expect(erasedFact).toMatchObject({ supportDeletionNote: 'supporto cancellato su richiesta', data: { status: 'redacted' } });
    expect(JSON.stringify(sourceAfter)).not.toContain(responseText);
    expect(JSON.stringify(sourceAfter)).not.toContain(evidenceId);

    const linkedAfter = await owner.getProjectEventHistory(linked.projectId);
    const supportedFact = linkedAfter.events.find((event) => event.type === 'project_created' && event.refs.evidenceId);
    expect(supportedFact).toMatchObject({ supportDeletionNote: 'supporto cancellato su richiesta' });
    expect(supportedFact?.refs.evidenceId).not.toBe(evidenceId);
    expect((await owner.getProject(linked.projectId)).projectId).toBe(linked.projectId);
    expect(await eraseAndReadStream(target.projectId, sourceCursor)).toContain('supporto cancellato su richiesta');
  }, 90_000);

  it('rejects malformed IDs and requires exactly one target', async () => {
    await expect(environment.runCli(['erase'])).rejects.toThrow(/Usage:/);
    await expect(environment.runCli(['erase', '--project', 'not-an-id'])).rejects.toThrow(/valid UUID/);
    await expect(environment.runCli(['erase', '--project', randomUUID(), '--session', randomUUID()])).rejects.toThrow(/Usage:/);
  });
});
