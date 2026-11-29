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

async function waitForProjectEvent(projectId: string, after: number, eventName: string): Promise<void> {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`, {
    headers: { cookie },
    signal: controller.signal,
  });
  if (!response.ok || !response.body) throw new Error(`Could not open the project event stream: ${response.status}.`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  try {
    while (!transcript.includes(`event: ${eventName}`)) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`The ${eventName} event stream closed early: ${transcript}`);
      transcript += decoder.decode(chunk.value, { stream: true });
      if (transcript.includes('event: resync')) throw new Error(`The ${eventName} event stream requested resync: ${transcript}`);
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
}

async function createReadyProject(topic: string): Promise<string> {
  const receipt = await client.createProject({
    commandId: newCommandId(),
    topic,
    goal: { expectedKnowledge: 'Understand replication', expectedCapabilities: 'Explain replication lag' },
  });
  await waitForProjectEvent(receipt.projectId, receipt.seq, 'project_created');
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
  const deadline = Date.now() + 15_000;
  let exercise = await client.getExercise(projectId, exerciseId);
  while (exercise.phase === 'evaluating' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    exercise = await client.getExercise(projectId, exerciseId);
  }
  if (exercise.phase === 'evaluating') throw new Error(`Evaluation did not finish: ${JSON.stringify(exercise)}`);
  return exercise;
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
    client = new MentatClient({
      baseUrl,
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set('cookie', cookie);
        return fetch(input, { ...init, headers });
      },
    });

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
      { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-b' },
      { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-c' },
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
  });

  it('erases suspended and active sessions from focus and refuses to resume them', async () => {
    const projectId = await createReadyProject('Erase learner focus');
    const first = await client.activateSession(projectId, {
      commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a',
    });
    const firstId = first.refs.sessionId;
    if (!firstId) throw new Error('Missing first session ID.');
    const second = await client.activateSession(projectId, {
      commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-b',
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
      commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-b',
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
  });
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
});
