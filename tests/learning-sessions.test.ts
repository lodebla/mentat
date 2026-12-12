import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import type { ModelConfigurationRequest } from '../packages/contract/src/index';
import { MentatApiError, MentatClient, newCommandId } from '../packages/sdk/src/index';
import { CredentialVault } from '../packages/secrets/src/vault';
import { processExerciseEvaluation } from '../apps/worker/src/exercise-evaluations';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const openItem = {
  itemId: 'replication-lag/L2/003',
  knowledgeTarget: 'replication-lag',
  targetRevision: 1,
  memoryMeasurement: 'none',
  difficultyBand: 'intermediate',
  level: 2,
  type: 'open_short',
  prompt: 'Un utente modifica il proprio profilo e subito dopo lo rilegge da una replica. Quale comportamento potrebbe osservare e perché?',
  estimatedDurationSeconds: 90,
  referenceAnswer: 'Potrebbe rivedere il profilo vecchio: la replica non ha ancora ricevuto la modifica dal primary (replication lag).',
  evaluation: { criteria: [
    { id: 'c1', text: 'Identifica la possibilità di leggere il dato precedente' },
    { id: 'c2', text: 'Spiega il ritardo di propagazione verso la replica' },
  ] },
  version: 1,
  status: 'validated',
};

let environment: TestEnvironment;
let database: DatabaseConnection;
let client: MentatClient;
let baseUrl = '';
let cookie = '';
let providerAddress = '';
let providerServer: ReturnType<typeof createServer>;
let providerEntered: (() => void) | undefined;
let releaseProvider: (() => void) | undefined;
let providerGate: Promise<void> | undefined;

function respondWithVerdict(response: ServerResponse): void {
  const verdict = {
    criteria: [
      { id: 'c1', met: true, quote: 'replica' },
      { id: 'c2', met: true, quote: 'valore precedente' },
    ],
    misconceptions: [],
    flags: [],
  };
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(`data: ${JSON.stringify({
    id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model',
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'submit_verdict', arguments: JSON.stringify(verdict) } }] }, finish_reason: null }],
  })}\n\n`);
  response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"local-test-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":40,"completion_tokens":9,"total_tokens":49}}\n\n');
  response.end('data: [DONE]\n\n');
}

async function handleProvider(_request: IncomingMessage, response: ServerResponse): Promise<void> {
  providerEntered?.();
  if (providerGate) await providerGate;
  respondWithVerdict(response);
}

function clientWithCookie(sessionCookie: string): MentatClient {
  return new MentatClient({
    baseUrl,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('cookie', sessionCookie);
      return fetch(input, { ...init, headers });
    },
  });
}

async function signIn(email: string, password: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identifier: email, password }),
  });
  expect(response.status, environment.logs).toBe(200);
  return response.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
}

/** Reads the project stream until the whole `eventName` frame (data line included) has arrived, and returns the transcript. */
async function readProjectEvent(sessionCookie: string, projectId: string, after: number, eventName: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`, {
    headers: { cookie: sessionCookie },
    // The stream never ends by itself: bound the wait for a fact the worker or the erasure still has to publish.
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok || !response.body) throw new Error(`Could not open the project event stream: ${response.status}.`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const marker = `event: ${eventName}\n`;
  let transcript = '';
  try {
    for (;;) {
      const start = transcript.indexOf(marker);
      if (start !== -1 && transcript.includes('\n\n', start)) return transcript;
      if (transcript.includes('event: resync')) throw new Error(`The ${eventName} event stream requested resync: ${transcript}`);
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`The ${eventName} event stream closed early: ${transcript}`);
      transcript += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function createReadyProject(topic: string): Promise<string> {
  const receipt = await client.createProject({
    commandId: newCommandId(),
    topic,
    goal: { expectedKnowledge: 'Understand replication', expectedCapabilities: 'Explain replication lag' },
  });
  await readProjectEvent(cookie, receipt.projectId, receipt.seq, 'project_created');
  return receipt.projectId;
}

async function seedExercise(projectId: string, sessionId: string): Promise<string> {
  const exerciseId = randomUUID();
  await database.pool.query(
    `INSERT INTO exercise_administrations (id, account_id, project_id, session_id, item, target_id, target_revision, shown_at, target_statement)
     SELECT $1, account_id, id, $2, $3::jsonb, 'replication-lag', 1, now(), 'Spiegare il replication lag' FROM projects WHERE id = $4`,
    [exerciseId, sessionId, JSON.stringify(openItem), projectId],
  );
  return exerciseId;
}

async function expectApiError(promise: Promise<unknown>, status: number, code: string): Promise<MentatApiError> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(MentatApiError);
  expect(error).toMatchObject({ status, code });
  return error as MentatApiError;
}
async function waitForEvaluation(projectId: string, exerciseId: string) {
  const deadline = Date.now() + 60_000;
  let exercise = await client.getExercise(projectId, exerciseId);
  while (exercise.phase === 'evaluating' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    exercise = await client.getExercise(projectId, exerciseId);
  }
  if (exercise.phase === 'evaluating') throw new Error(`Evaluation did not finish: ${JSON.stringify(exercise)}`);
  return exercise;
}

/** Commits, in one transaction, an answered and evaluated exercise of `sessionId` and a fact of `otherProjectId` supported by its evidence. */
async function insertSessionFacts(input: {
  readonly accountId: string;
  readonly projectId: string;
  readonly otherProjectId: string;
  readonly sessionId: string;
  readonly exerciseId: string;
  readonly responseText: string;
  readonly linkViaCause: boolean;
}): Promise<string> {
  const now = environment.clock.now();
  const evidenceId = randomUUID();
  const connection = await database.pool.connect();
  try {
    await connection.query('BEGIN');
    // An answered administration, as the answer fact below describes it (difficulty still pending): an evidence always comes from an
    // answer (TAUGHT reads the evidence for the snapshot's covered targets, on every read of the project).
    await connection.query(
      `INSERT INTO exercise_administrations
         (id, account_id, project_id, item, target_id, target_revision, shown_at, evaluation_status, answer, answered_at, answer_event_id)
       VALUES ($1, $2, $3, $4::jsonb, $5, 1, $6, 'pending', $7::jsonb, $6, $8)`,
      [input.exerciseId, input.accountId, input.projectId, JSON.stringify({ itemId: 'erasure-fixture', knowledgeTarget: 'erasure-fixture', targetRevision: '1',
        type: 'open_short', level: 2, memoryMeasurement: 'none', difficultyBand: 'intermediate', prompt: 'Spiega il comportamento.',
        referenceAnswer: 'Risposta di riferimento.', evaluation: { criteria: [{ id: 'c1', text: 'Indica la causa.' }, { id: 'c2', text: 'Indica l’effetto.' }] },
        estimatedDurationSeconds: 30, version: 1, status: 'validated' }), 'erasure-fixture', now,
        JSON.stringify({ kind: 'answer', response: { type: 'open_short', text: 'Una risposta.' } }), randomUUID()],
    );

    const sessionEvents = await connection.query<{ seq: number }>(
      'SELECT COALESCE(max(seq), 0)::int + 1 AS seq FROM project_events WHERE project_id = $1',
      [input.projectId],
    );
    const sessionSeq = sessionEvents.rows[0]?.seq ?? 1;
    const commandId = newCommandId();
    const sessionEventId = randomUUID();
    const workId = randomUUID();
    const evaluationRunId = randomUUID();
    await connection.query(
      `INSERT INTO work_items
         (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, exercise_id)
       VALUES ($1, $2, $3, $4, 'evaluate_exercise', 'completed', 1, $5, $6)`,
      [workId, input.accountId, commandId, input.projectId, now, input.exerciseId],
    );
    await connection.query(
      `INSERT INTO exercise_evaluation_runs (id, exercise_id, work_id, cycle_number, status, created_at, closed_at)
       VALUES ($1, $2, $3, 1, 'evaluated', $4, $4)`,
      [evaluationRunId, input.exerciseId, workId, now],
    );
    await connection.query(
      'UPDATE work_items SET cycle_id = $2, completed_seq = 1, completed_at = $3 WHERE id = $1',
      [workId, evaluationRunId, now],
    );
    await connection.query(
      `INSERT INTO exercise_evidences
         (id, exercise_id, evaluation_run_id, account_id, project_id, target_id, target_revision, outcome,
          criteria, detail, engine_version, policy_version, answered_at, created_at)
       VALUES ($1, $2, $3, $4, $5, 'erasure-fixture', 1, 'pass', '[]'::jsonb, '{}'::jsonb, 'fixture', 'fixture', $6, $6)`,
      [evidenceId, input.exerciseId, evaluationRunId, input.accountId, input.projectId, now],
    );
    await connection.query(
      `INSERT INTO exercise_clarifications (id, exercise_id, account_id, project_id, round, question, status, explanation, asked_at, explained_at)
       VALUES ($1, $2, $3, $4, 1, $5, 'explained', 'Spiegazione del testo.', $6, $6)`,
      [randomUUID(), input.exerciseId, input.accountId, input.projectId, `Domanda ${input.responseText}`, now],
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
    await connection.query(
      `INSERT INTO project_events
         (project_id, seq, event_id, schema_version, session_id, event_type, occurred_at, caused_by, refs, data)
       VALUES ($1, $2, $3, 1, $4, 'exercise_answer_submitted', $5, $6, $7::jsonb, $8::jsonb)`,
      [input.projectId, sessionSeq, sessionEventId, input.sessionId, now, commandId, JSON.stringify({ exerciseId: input.exerciseId, workId, evaluationRunId }), JSON.stringify(sessionView)],
    );

    const linkedEvents = await connection.query<{ seq: number }>(
      'SELECT COALESCE(max(seq), 0)::int + 1 AS seq FROM project_events WHERE project_id = $1',
      [input.otherProjectId],
    );
    const linkedSeq = linkedEvents.rows[0]?.seq ?? 1;
    const otherProject = await connection.query<{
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
    await connection.query(
      `INSERT INTO project_events
         (project_id, seq, event_id, schema_version, event_type, occurred_at, caused_by, refs, data)
       VALUES ($1, $2, $3, 1, 'project_created', $4, $5, $6::jsonb, $7::jsonb)`,
      [input.otherProjectId, linkedSeq, randomUUID(), now, input.linkViaCause ? commandId : null, JSON.stringify({ projectId: input.otherProjectId, evidenceId }), JSON.stringify(projectView)],
    );
    await connection.query('COMMIT');
  } catch (error) {
    await connection.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
  return evidenceId;
}

describe('learner focus and suspended session continuity', () => {
  beforeAll(async () => {
    providerServer = createServer((request, response) => { void handleProvider(request, response); });
    providerServer.listen(0, '127.0.0.1');
    await once(providerServer, 'listening');
    const address = providerServer.address();
    if (!address || typeof address === 'string') throw new Error('The controlled provider did not bind a port.');
    providerAddress = `http://127.0.0.1:${address.port}/v1`;

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    baseUrl = environment.baseUrl ?? '';
    if (!baseUrl) throw new Error('The test web server did not start.');
    database = createDatabase(environment.databaseUrl);
    const bootstrap = await createBootstrapCode(environment);
    const response = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: bootstrap, email: 'focus@example.test', password: 'a-focus-test-password', birthYear: 1990 }),
    });
    if (response.status !== 201) throw new Error(`Bootstrap failed: ${response.status} ${await response.text()}`);
    cookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    client = clientWithCookie(cookie);

    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerAddress}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('The provider endpoint credential was not stored.');
    const reviewer: ModelConfigurationRequest = {
      role: 'reviewer',
      provider: 'openai-compatible',
      api: 'openai-completions',
      accessMode: 'local',
      model: 'local-test-model',
      endpointCredentialId: endpoint.credentialId,
      apiKeyCredentialId: null,
      parameters: { reasoningEffort: 'high' },
    };
    await client.configureModel(reviewer);
  }, 120_000);

  afterAll(async () => {
    releaseProvider?.();
    await database?.pool.end();
    await environment?.close();
    if (providerServer) {
      const closed = once(providerServer, 'close');
      providerServer.close();
      await closed;
    }
  }, 60_000);

  it('serializes concurrent activations by activation version and keeps suspended session IDs', async () => {
    const projectId = await createReadyProject('Concurrent focus changes');
    const initial = await client.activateSession(projectId, {
      commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a',
    });
    const originalSessionId = initial.refs.sessionId;
    if (!originalSessionId) throw new Error('The first activation did not return its session ID.');

    const competingCommands = [
      { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-b', newChat: true },
      { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-c', newChat: true },
    ] as const;
    const outcomes = await Promise.all(competingCommands.map(async (command) => {
      try {
        return { kind: 'receipt' as const, receipt: await client.activateSession(projectId, command) };
      } catch (error) {
        return { kind: 'error' as const, error };
      }
    }));
    expect(outcomes.filter((outcome) => outcome.kind === 'receipt')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.kind === 'error')).toHaveLength(1);
    const winnerIndex = outcomes.findIndex((outcome) => outcome.kind === 'receipt');
    const winner = outcomes[winnerIndex];
    const stale = outcomes.find((outcome) => outcome.kind === 'error');
    if (!winner || winner.kind !== 'receipt' || !stale || stale.kind !== 'error') throw new Error('The activation race did not produce one winner and one stale command.');
    const winnerSessionId = winner.receipt.refs.sessionId;
    if (!winnerSessionId) throw new Error('The winning activation did not return its session ID.');
    expect(winner.receipt.status).toBe('completed');
    expect(stale.error).toMatchObject({ status: 409, code: 'stale' });

    const snapshot = await client.getProject(projectId);
    expect(snapshot.focus.activationVersion).toBe(2);
    expect(snapshot.focus.activeSessionId).toBe(winnerSessionId);
    expect(snapshot.focus.sessions).toContainEqual(expect.objectContaining({ sessionId: originalSessionId, nodeId: 'node-a', status: 'suspended' }));
    expect(snapshot.focus.sessions.filter((session) => session.status === 'active')).toHaveLength(1);
    expect(await client.activateSession(projectId, competingCommands[winnerIndex]!)).toEqual(winner.receipt);
  }, 90_000);

  it('erases suspended and active sessions from focus and refuses to resume them', async () => {
    const projectId = await createReadyProject('Erase learner focus');
    const first = await client.activateSession(projectId, {
      commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a',
    });
    const firstId = first.refs.sessionId;
    if (!firstId) throw new Error('Missing first session ID.');
    const second = await client.activateSession(projectId, {
      commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-b', newChat: true,
    });
    const secondId = second.refs.sessionId;
    if (!secondId) throw new Error('Missing second session ID.');
    const secondExerciseId = await seedExercise(projectId, secondId);

    expect(await environment.runCli(['erase', '--session', firstId])).toBe('Session erased.');
    const afterFirst = await client.getProject(projectId);
    expect(afterFirst.focus.sessions.map((session) => session.sessionId)).not.toContain(firstId);
    expect(afterFirst.focus.activeSessionId).toBe(secondId);
    await expect(client.activateSession(projectId, {
      commandId: newCommandId(), expectedActivationVersion: afterFirst.focus.activationVersion,
      nodeId: 'node-a', sessionId: firstId,
    })).rejects.toMatchObject({ status: 404 });

    expect(await environment.runCli(['erase', '--session', secondId])).toBe('Session erased.');
    await expect(client.getExercise(projectId, secondExerciseId)).rejects.toMatchObject({ status: 404 });
    const afterSecond = await client.getProject(projectId);
    expect(afterSecond.focus.sessions).toEqual([]);
    expect(afterSecond.focus.activeSessionId).toBeNull();
    expect(afterSecond.focus.activationVersion).toBeGreaterThan(afterFirst.focus.activationVersion);
  }, 90_000);

  it('removes erased answers from later session switch history', async () => {
    const disclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'reviewer');
    if (!disclosure) throw new Error('Missing reviewer disclosure.');
    await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    const projectId = await createReadyProject('Erasure of historical focus');
    const first = await client.activateSession(projectId, {
      commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a',
    });
    const sessionId = first.refs.sessionId;
    if (!sessionId) throw new Error('Missing session ID.');
    const exerciseId = await seedExercise(projectId, sessionId);
    const secret = 'sensitive historical answer 579';
    await client.submitExerciseAnswer(projectId, {
      commandId: newCommandId(), exerciseId,
      answer: { kind: 'answer', response: { type: 'open_short', text: secret } },
    });
    await client.activateSession(projectId, {
      commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-b',
    });
    await client.activateSession(projectId, {
      commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'node-c',
    });
    expect(JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100))).toContain(secret);
    expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session erased.');
    expect(JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100))).not.toContain(secret);
  }, 90_000);

  it('does not leave an unanswered exercise and keeps pending work on its suspended session', async () => {
    const reviewerDisclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'reviewer');
    if (!reviewerDisclosure) throw new Error('The reviewer provider disclosure was not published.');
    await client.acknowledgeProviderDisclosure({ role: reviewerDisclosure.role, disclosureId: reviewerDisclosure.disclosureId });
    const projectId = await createReadyProject('Pending activity continuity');
    const initial = await client.activateSession(projectId, {
      commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a',
    });
    const sessionId = initial.refs.sessionId;
    if (!sessionId) throw new Error('The initial activation did not return its session ID.');
    const exerciseId = await seedExercise(projectId, sessionId);
    await expectApiError(client.activateSession(projectId, {
      commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-blocked',
    }), 409, 'conflict');
    expect(await client.getProject(projectId)).toMatchObject({ focus: { activationVersion: 1, activeSessionId: sessionId } });

    await client.submitExerciseAnswer(projectId, {
      commandId: newCommandId(), exerciseId,
      answer: { kind: 'answer', response: { type: 'open_short', text: 'La replica può mostrare il valore precedente.' } },
    });
    const providerStarted = Promise.withResolvers<void>();
    const providerResponse = Promise.withResolvers<void>();
    providerEntered = providerStarted.resolve;
    releaseProvider = providerResponse.resolve;
    providerGate = providerResponse.promise;
    await client.closeExerciseDifficulty(projectId, {
      commandId: newCommandId(), exerciseId, choice: 'effortful',
    });
    await providerStarted.promise;

    const switched = await client.activateSession(projectId, {
      commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-b', newChat: true,
    });
    const pending = await client.getProject(projectId);
    const suspended = pending.focus.sessions.find((session) => session.sessionId === sessionId);
    expect(suspended).toMatchObject({
      status: 'suspended',
      activities: [expect.objectContaining({
        exerciseId,
        targetId: 'replication-lag',
        targetRevision: '1',
        version: 3,
        phase: 'evaluating',
      })],
    });
    const pendingExercise = suspended?.activities.find((activity) => activity.exerciseId === exerciseId);
    expect(pendingExercise).toMatchObject({
      answer: { kind: 'answer', response: { type: 'open_short', text: 'La replica può mostrare il valore precedente.' } },
      difficulty: { status: 'recorded', value: 'effortful' },
    });
    expect(pendingExercise && 'workId' in pendingExercise ? pendingExercise.workId : null).toBeTruthy();
    expect(pendingExercise && 'evaluationRunId' in pendingExercise ? pendingExercise.evaluationRunId : null).toBeTruthy();
    expect(pending.focus.activeSessionId).toBe(switched.refs.sessionId);

    providerGate = undefined;
    providerResponse.resolve();
    releaseProvider = undefined;
    const completedExercise = await waitForEvaluation(projectId, exerciseId);
    if (completedExercise.phase !== 'evaluated') throw new Error(`Evaluation failed: ${JSON.stringify(completedExercise)}`);
    providerEntered = undefined;
    const completed = await client.getProject(projectId);
    const completedSession = completed.focus.sessions.find((session) => session.sessionId === sessionId);
    expect(completedSession?.activities.find((activity) => activity.exerciseId === exerciseId)).toMatchObject({
      exerciseId,
      targetId: 'replication-lag',
      targetRevision: '1',
      version: 4,
      phase: 'evaluated',
      evaluationRunId: pendingExercise && 'evaluationRunId' in pendingExercise ? pendingExercise.evaluationRunId : null,
    });
    expect(completed.focus.activeSessionId).toBe(switched.refs.sessionId);
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    expect(history.events.find((event) => event.type === 'exercise_evaluation_completed' && event.refs.exerciseId === exerciseId))
      .toMatchObject({ sessionId, data: { exerciseId, phase: 'evaluated' } });
    const resumed = await client.activateSession(projectId, {
      commandId: newCommandId(),
      expectedActivationVersion: 2,
      nodeId: 'node-a',
      sessionId,
    });
    expect(resumed.refs.sessionId).toBe(sessionId);
    const resumedFocus = await client.getProject(projectId);
    expect(resumedFocus.focus).toMatchObject({ activationVersion: 3, activeSessionId: sessionId });
    expect(resumedFocus.focus.sessions.filter((session) => session.status === 'active')).toHaveLength(1);
    expect(resumedFocus.focus.sessions.find((session) => session.sessionId === sessionId)?.activities)
      .toContainEqual(expect.objectContaining({ exerciseId, phase: 'evaluated', evaluationRunId: completedExercise.evaluationRunId }));
  }, 120_000);

  it('discards a provider result that arrives after its session was erased', async () => {
    const disclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'reviewer');
    if (!disclosure) throw new Error('Missing reviewer disclosure.');
    await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    const projectId = await createReadyProject('Erasure of active provider work');
    const activation = await client.activateSession(projectId, {
      commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'private-node',
    });
    const sessionId = activation.refs.sessionId;
    if (!sessionId) throw new Error('Missing session ID.');
    const exerciseId = await seedExercise(projectId, sessionId);
    const secret = 'replica valore precedente secret 883';
    const submitted = await client.submitExerciseAnswer(projectId, {
      commandId: newCommandId(), exerciseId,
      answer: { kind: 'answer', response: { type: 'open_short', text: secret } },
    });
    const workId = submitted.refs.workId;
    if (!workId) throw new Error('Missing evaluation work ID.');
    await environment.killWorkers();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    providerEntered = entered.resolve;
    providerGate = release.promise;
    releaseProvider = release.resolve;
    const errors = vi.spyOn(console, 'error');
    try {
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      const vault = new CredentialVault(database.pool, environment.masterKeyFile, () => environment.clock.now());
      const running = processExerciseEvaluation({ database, vault, boss: {} as never, now: () => environment.clock.now() }, workId);
      await entered.promise;
      expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session erased.');
      release.resolve();
      await running;
      expect(errors).not.toHaveBeenCalled();
      await expect(client.getExercise(projectId, exerciseId)).rejects.toMatchObject({ status: 404 });
      const snapshot = await client.getProject(projectId);
      expect(snapshot.focus.sessions).toEqual([]);
      const history = await client.getProjectEventHistory(projectId, undefined, 100);
      expect(JSON.stringify(history)).not.toContain(secret);
      expect(history.events.filter((event) => event.type === 'exercise_evaluation_completed')).toHaveLength(0);
    } finally {
      errors.mockRestore();
      release.resolve();
      providerEntered = undefined;
      providerGate = undefined;
      releaseProvider = undefined;
    }
  }, 90_000);

  // The erasure CLI fixtures below use their own learner account, so its project list holds only their projects.
  describe('targeted erasure CLI', () => {
    const ownerPassword = 'a-long-erasure-owner-password';
    let owner: MentatClient;
    let ownerCookie = '';
    let ownerAccountId = '';

    beforeAll(async () => {
      ownerAccountId = (await client.createAccount({ email: 'erase-owner@example.test', password: ownerPassword, birthYear: 1990 })).accountId;
      ownerCookie = await signIn('erase-owner@example.test', ownerPassword);
      owner = clientWithCookie(ownerCookie);
    }, 30_000);

    it('erases a project by ID, retains account access, hides it from every owner, and invalidates queued work', async () => {
      // Project creation work stays queued until the erasure has run.
      await environment.killWorkers();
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
      const sessionId = randomUUID();
      const evidenceId = await insertSessionFacts({
        accountId: ownerAccountId,
        projectId: created.projectId,
        otherProjectId: linked.projectId,
        sessionId,
        exerciseId: randomUUID(),
        responseText: 'project-erase-session-secret-881',
        linkViaCause: true,
      });
      const linkedBefore = await owner.getProjectEventHistory(linked.projectId);
      const linkedCursor = linkedBefore.events.at(-1)?.seq ?? 0;

      const secondAccount = await client.createAccount({
        email: 'erase-other@example.test',
        password: 'a-long-erasure-other-password',
        birthYear: 1995,
      });
      const other = clientWithCookie(await signIn(secondAccount.email, 'a-long-erasure-other-password'));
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
      expect(await readProjectEvent(ownerCookie, linked.projectId, linkedCursor, 'project_support_deleted'))
        .toContain('supporto cancellato su richiesta');
      expect((await owner.getSession()).accountId).toBe(ownerAccountId);
      expect((await fetch(`${baseUrl}/api/projects/${created.projectId}/events/history`, { headers: { cookie: ownerCookie } })).status).toBe(404);
      expect((await fetch(`${baseUrl}/api/projects/${created.projectId}/events?after=1`, { headers: { cookie: ownerCookie } })).status).toBe(404);

      await environment.startWorker();
      expect((await owner.getProject(linked.projectId)).projectId).toBe(linked.projectId);
      await expect(owner.getProject(created.projectId)).rejects.toMatchObject({ status: 404 });
    }, 120_000);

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
        accountId: ownerAccountId,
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
      expect((await database.pool.query('SELECT 1 FROM exercise_clarifications WHERE exercise_id = $1', [exerciseId])).rowCount).toBe(0);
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
      expect(await readProjectEvent(ownerCookie, target.projectId, sourceCursor, 'session_support_deleted')).toContain('supporto cancellato su richiesta');
    }, 90_000);

    it('rejects malformed IDs and requires exactly one target', async () => {
      await expect(environment.runCli(['erase'])).rejects.toThrow(/Usage:/);
      await expect(environment.runCli(['erase', '--project', 'not-an-id'])).rejects.toThrow(/valid UUID/);
      await expect(environment.runCli(['erase', '--project', randomUUID(), '--session', randomUUID()])).rejects.toThrow(/Usage:/);
    }, 60_000);
  });
});
