import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { rename } from 'node:fs/promises';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExerciseView, ModelConfigurationRequest } from '../packages/contract/src/index';
import { MentatApiError, MentatClient, newCommandId } from '../packages/sdk/src/index';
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
  evaluation: {
    criteria: [
      { id: 'c1', text: 'Identifica la possibilità di leggere il dato precedente' },
      { id: 'c2', text: 'Collega il problema al replication lag' },
    ],
  },
  version: 1,
  status: 'validated',
};

const choiceItem = {
  itemId: 'replica-roles/L1/002',
  knowledgeTarget: 'replica-roles',
  targetRevision: 1,
  memoryMeasurement: 'none',
  difficultyBand: 'intermediate',
  level: 1,
  type: 'multiple_choice',
  prompt: 'In una configurazione primary-replica, dove vengono eseguite le scritture?',
  options: [
    { id: 'o1', text: 'Sul primary', correct: true },
    { id: 'o2', text: 'Su una replica scelta a caso', correct: false },
    { id: 'o3', text: 'Sulla replica meno carica', correct: false },
    { id: 'o4', text: 'Su tutte le replica in parallelo', correct: false },
  ],
  estimatedDurationSeconds: 20,
  version: 1,
  status: 'validated',
};

const learnerText = 'Potrebbe rivedere il profilo vecchio perché la replica non è aggiornata.';
const learnerQuote = 'rivedere il profilo vecchio';
const openAnswer = { kind: 'answer', response: { type: 'open_short', text: learnerText } } as const;
const choiceAnswer = { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } as const;

type ProviderStep = 'verdict' | 'server_error' | 'busy' | { readonly hold: Promise<void> };

let environment: TestEnvironment;
let baseUrl = '';
let cookie = '';
let providerAddress = '';
let providerRequests = 0;
let endpointCredentialId = '';
let providerScript: ProviderStep[] = [];
let server: ReturnType<typeof createServer>;
let database: DatabaseConnection;
let client: MentatClient;

function learnerAnswerOf(body: unknown): string {
  const messages = (body as { messages?: { role: string; content: unknown }[] }).messages ?? [];
  const user = [...messages].reverse().find((message) => message.role === 'user');
  const text = typeof user?.content === 'string'
    ? user.content
    : Array.isArray(user?.content) ? (user.content as { text?: string }[]).map((part) => part.text ?? '').join('') : '';
  return (JSON.parse(text) as { learnerAnswer: string }).learnerAnswer;
}

function sendVerdict(response: ServerResponse, learnerAnswer: string): void {
  const verdict = {
    criteria: [
      { id: 'c1', met: true, quote: learnerAnswer.includes(learnerQuote) ? learnerQuote : learnerAnswer },
      { id: 'c2', met: false, quote: null },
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

async function handleProvider(request: IncomingMessage, response: ServerResponse): Promise<void> {
  let raw = '';
  for await (const chunk of request) raw += Buffer.from(chunk).toString('utf8');
  providerRequests += 1;
  const step = providerScript.shift() ?? 'verdict';
  if (typeof step === 'object') await step.hold;
  if (step === 'busy') {
    response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
    response.end(JSON.stringify({ error: { message: 'Rate limit reached' } }));
    return;
  }
  if (step === 'server_error') {
    response.writeHead(500, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'provider failed' } }));
    return;
  }
  sendVerdict(response, learnerAnswerOf(JSON.parse(raw)));
}

function holdNextProviderResponse(): () => void {
  let release!: () => void;
  providerScript.push({ hold: new Promise<void>((resolve) => { release = resolve; }) });
  return release;
}

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 25_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)} [providerRequests=${providerRequests}]`);
}

async function createReadyProject(topic: string): Promise<string> {
  const receipt = await client.createProject({
    commandId: newCommandId(),
    topic,
    goal: { expectedKnowledge: 'Understand replication', expectedCapabilities: 'Explain replication lag' },
  });
  await eventually(() => client.getProject(receipt.projectId), (project) => project.status === 'ready', 'The project did not become ready.');
  return receipt.projectId;
}

/** The administration command belongs to E05; until it exists the fixture is seeded at the boundary. */
async function seedExercise(projectId: string, item: unknown, revision = '1'): Promise<string> {
  const exerciseId = randomUUID();
  await database.pool.query(
    `INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, shown_at, target_statement)
     SELECT $1, account_id, id, $2::jsonb, 'replication-lag', $4, now(), 'Spiegare il replication lag' FROM projects WHERE id = $3`,
    [exerciseId, JSON.stringify(item), projectId, revision],
  );
  return exerciseId;
}

async function eventsOf(projectId: string, type: string): Promise<{ eventId: string; data: unknown }[]> {
  const page = await client.getProjectEventHistory(projectId, undefined, 100);
  return page.events.filter((event) => event.type === type).map((event) => ({ eventId: event.eventId, data: event.data }));
}

function phaseOf(view: ExerciseView): string {
  return view.phase;
}

async function expectApiError(promise: Promise<unknown>, status: number, code: string): Promise<MentatApiError> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(MentatApiError);
  expect(error).toMatchObject({ status, code });
  return error as MentatApiError;
}

describe('transactional contracts of evaluative work', () => {
  beforeAll(async () => {
    server = createServer((request, response) => { void handleProvider(request, response); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('The controlled provider did not bind a port.');
    providerAddress = `http://127.0.0.1:${address.port}/v1`;

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    baseUrl = environment.baseUrl ?? '';
    database = createDatabase(environment.databaseUrl);
    const bootstrap = await createBootstrapCode(environment);
    const response = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: bootstrap, email: 'assessment@example.test', password: 'an-assessment-password', birthYear: 1995 }),
    });
    if (response.status !== 201) throw new Error(`Bootstrap failed: ${response.status} ${await response.text()}`);
    cookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    client = clientAt();

    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerAddress}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('The endpoint credential was not stored.');
    endpointCredentialId = endpoint.credentialId;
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
    await database?.pool.end();
    await environment?.close();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }, 60_000);

  function clientAt(): MentatClient {
    return new MentatClient({
      baseUrl: environment.baseUrl ?? baseUrl,
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set('cookie', cookie);
        return fetch(input, { ...init, headers });
      },
    });
  }

  it('shows only the learner item and rejects empty or foreign selections without saving', async () => {
    const projectId = await createReadyProject('Safe learner exercise');
    const exerciseId = await seedExercise(projectId, choiceItem);
    const view = await client.getExercise(projectId, exerciseId);
    expect(view).toMatchObject({ phase: 'awaiting_answer', item: { prompt: choiceItem.prompt, estimatedDurationSeconds: choiceItem.estimatedDurationSeconds } });
    expect(JSON.stringify(view)).not.toMatch(/"correct"|"criteria"|"outcome"|"elo"|"referenceAnswer"/i);
    for (const selectedOptionIds of [[], ['missing'], ['o1', 'o1']]) {
      await expect(client.submitExerciseAnswer(projectId, {
        commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds } },
      })).rejects.toThrow();
      expect((await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
    }
  }, 60_000);

  it('preserves arbitrary target revisions through the evaluation', async () => {
    const projectId = await createReadyProject('String target revision');
    const exerciseId = await seedExercise(projectId, { ...choiceItem, targetRevision: 'r1' }, 'r1');
    expect(await client.getExercise(projectId, exerciseId)).toMatchObject({ targetRevision: 'r1' });
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: choiceAnswer });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    const result = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    expect(result).toMatchObject({ targetRevision: 'r1', phase: 'evaluated', evidence: { outcome: 'pass' } });
  }, 60_000);

  it('requires the current role disclosure before accepting an answer that will be sent to a provider', async () => {
    const reviewer = (await client.getProviderDisclosures()).find((entry) => entry.role === 'reviewer');
    if (!reviewer) throw new Error('The reviewer provider disclosure was not published.');
    expect(reviewer.acknowledgedAt).toBeNull();

    const projectId = await createReadyProject('Provider information preflight');
    const exerciseId = await seedExercise(projectId, openItem);
    const commandId = newCommandId();
    await expectApiError(
      client.submitExerciseAnswer(projectId, { commandId, exerciseId, answer: openAnswer }),
      428,
      'provider_disclosure_required',
    );
    expect(providerRequests).toBe(0);
    await expect(client.getExercise(projectId, exerciseId)).resolves.toMatchObject({ phase: 'awaiting_answer' });

    await client.acknowledgeProviderDisclosure({ role: reviewer.role, disclosureId: reviewer.disclosureId });
    await client.configureModel({
      role: 'reviewer',
      provider: 'openai-compatible',
      api: 'openai-completions',
      accessMode: 'local',
      model: 'updated-local-test-model',
      endpointCredentialId,
      apiKeyCredentialId: null,
      parameters: { reasoningEffort: 'high' },
    });
    const updatedReviewer = (await client.getProviderDisclosures()).find((entry) => entry.role === 'reviewer');
    if (!updatedReviewer) throw new Error('The updated reviewer disclosure was not published.');
    expect(updatedReviewer.disclosureId).not.toBe(reviewer.disclosureId);
    expect(updatedReviewer.acknowledgedAt).toBeNull();
    await expectApiError(
      client.submitExerciseAnswer(projectId, { commandId, exerciseId, answer: openAnswer }),
      428,
      'provider_disclosure_required',
    );
    expect(providerRequests).toBe(0);
    await client.acknowledgeProviderDisclosure({ role: updatedReviewer.role, disclosureId: updatedReviewer.disclosureId });
    await expect(client.submitExerciseAnswer(projectId, { commandId, exerciseId, answer: openAnswer }))
      .resolves.toMatchObject({ status: 'accepted' });
    await expect(client.getProviderDisclosures()).resolves.toEqual([
      expect.objectContaining({ role: 'reviewer', acknowledgedAt: expect.any(String) }),
    ]);
  }, 30_000);

  it('requires the current disclosure when an accepted answer is evaluated or retried', async () => {
    const projectId = await createReadyProject('Changed reviewer disclosure');
    const exerciseId = await seedExercise(projectId, openItem);
    const prior = (await client.getProviderDisclosures()).find((entry) => entry.role === 'reviewer');
    if (!prior) throw new Error('Missing reviewer disclosure.');
    await client.acknowledgeProviderDisclosure({ role: prior.role, disclosureId: prior.disclosureId });
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: openAnswer });
    await client.configureModel({
      role: 'reviewer', provider: 'openai-compatible', api: 'openai-completions',
      accessMode: 'local', model: 'different-reviewer', endpointCredentialId,
      apiKeyCredentialId: null, parameters: { reasoningEffort: 'high' },
    });
    const current = (await client.getProviderDisclosures()).find((entry) => entry.role === 'reviewer');
    if (!current) throw new Error('Missing changed reviewer disclosure.');
    const requests = providerRequests;
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await eventually(
      () => client.getExercise(projectId, exerciseId),
      (view) => view.phase === 'error',
      'The evaluation did not stop for changed provider information.',
    );
    expect(providerRequests).toBe(requests);
    await expectApiError(client.retryExerciseEvaluation(projectId, {
      commandId: newCommandId(), exerciseId,
    }), 428, 'provider_disclosure_required');
    await client.acknowledgeProviderDisclosure({ role: current.role, disclosureId: current.disclosureId });
    await client.retryExerciseEvaluation(projectId, { commandId: newCommandId(), exerciseId });
    await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not resume.');
  }, 90_000);

  it('requires a new disclosure when an endpoint credential is redirected to another origin', async () => {
    const before = (await client.getProviderDisclosures()).find((entry) => entry.role === 'reviewer');
    if (!before) throw new Error('Missing reviewer disclosure.');
    await client.acknowledgeProviderDisclosure({ role: before.role, disclosureId: before.disclosureId });
    await environment.runCli(
      ['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'],
      'http://127.0.0.1:45678/v1\n',
    );
    const after = (await client.getProviderDisclosures()).find((entry) => entry.role === 'reviewer');
    if (!after) throw new Error('Missing changed reviewer disclosure.');
    expect(after.disclosureId).not.toBe(before.disclosureId);
    expect(after.acknowledgedAt).toBeNull();
    const projectId = await createReadyProject('Changed endpoint disclosure');
    const exerciseId = await seedExercise(projectId, openItem);
    await expectApiError(client.submitExerciseAnswer(projectId, {
      commandId: newCommandId(), exerciseId, answer: openAnswer,
    }), 428, 'provider_disclosure_required');
    await environment.runCli(
      ['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'],
      `${providerAddress}\n`,
    );
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('The restored endpoint credential was not stored.');
    endpointCredentialId = endpoint.credentialId;
    const restored = (await client.getProviderDisclosures()).find((entry) => entry.role === 'reviewer');
    if (!restored) throw new Error('Missing restored reviewer disclosure.');
    await client.acknowledgeProviderDisclosure({ role: restored.role, disclosureId: restored.disclosureId });
  }, 90_000);

  it('keeps the submitted answer immutable: repeats return one work item, a different answer conflicts', async () => {
    providerScript = [];
    const projectId = await createReadyProject('Immutable answers');
    const exerciseId = await seedExercise(projectId, choiceItem);

    await expect(client.getExercise(projectId, exerciseId)).resolves.toMatchObject({ phase: 'awaiting_answer' });
    const firstCommandId = newCommandId();
    const receipts = await Promise.all([
      client.submitExerciseAnswer(projectId, { commandId: firstCommandId, exerciseId, answer: choiceAnswer }),
      client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: choiceAnswer }),
      client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: choiceAnswer }),
      client.submitExerciseAnswer(projectId, { commandId: firstCommandId, exerciseId, answer: choiceAnswer }),
    ]);
    for (const receipt of receipts) {
      expect(receipt).toMatchObject({ status: 'accepted', workId: (receipts[0] as { workId: string }).workId });
    }
    expect(new Set(receipts.map((receipt) => (receipt as { evaluationRunId: string }).evaluationRunId)).size).toBe(1);
    expect(new Set(receipts.map((receipt) => (receipt as { workId: string }).workId)).size).toBe(1);

    const submitted = await eventsOf(projectId, 'exercise_answer_submitted');
    expect(submitted).toHaveLength(1);

    const conflict = await expectApiError(
      client.submitExerciseAnswer(projectId, {
        commandId: newCommandId(),
        exerciseId,
        answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o2'] } },
      }),
      409,
      'conflict',
    );
    expect(conflict.details).toMatchObject({ conflictType: 'exercise_answer_already_submitted', factId: submitted[0]?.eventId });
    await expectApiError(
      client.submitExerciseAnswer(projectId, { commandId: firstCommandId, exerciseId, answer: { kind: 'dont_know' } }),
      409,
      'command_id_reused',
    );

    const view = await client.getExercise(projectId, exerciseId);
    expect(view).toMatchObject({ phase: 'difficulty_pending', answer: choiceAnswer, difficulty: { status: 'pending' } });
    expect(JSON.stringify(view)).not.toContain('"outcome"');

    const other = await seedExercise(projectId, choiceItem);
    await expectApiError(
      client.submitExerciseAnswer(projectId, {
        commandId: newCommandId(),
        exerciseId: other,
        answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['not-an-option'] } },
      }),
      400,
      'invalid_answer',
    );
    await expect(client.getExercise(projectId, other)).resolves.toMatchObject({ phase: 'awaiting_answer' });
  }, 90_000);

  it('paginates event history without overlapping multi-event pages', async () => {
    const projectId = await createReadyProject('History pagination');
    const exerciseId = await seedExercise(projectId, choiceItem);
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: choiceAnswer });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    const all = await client.getProjectEventHistory(projectId, undefined, 100);
    expect(all.events.length).toBeGreaterThan(2);
    const newest = await client.getProjectEventHistory(projectId, undefined, 2);
    expect(newest.nextBefore).not.toBeNull();
    const older = await client.getProjectEventHistory(projectId, newest.nextBefore ?? undefined, 2);
    expect(older.events.map((event) => event.seq)).toEqual(all.events.slice(-4, -2).map((event) => event.seq));
    expect(newest.events.map((event) => event.seq)).toEqual(all.events.slice(-2).map((event) => event.seq));
  }, 90_000);

  it('blocks the work until difficulty is closed, then enables and evaluates it in one atomic step', async () => {
    providerScript = [];
    providerRequests = 0;
    const projectId = await createReadyProject('Metadata barrier');
    const exerciseId = await seedExercise(projectId, openItem);

    await expectApiError(
      client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' }),
      409,
      'conflict',
    );
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: openAnswer });

    // Longer than the worker's dispatch interval: without the barrier the provider would be called.
    await new Promise((resolve) => setTimeout(resolve, 6_500));
    expect(providerRequests).toBe(0);
    await expect(client.getExercise(projectId, exerciseId)).resolves.toMatchObject({ phase: 'difficulty_pending' });

    const results = await Promise.allSettled([
      client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' }),
      client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'very_hard' }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(rejected?.reason).toMatchObject({ status: 409, code: 'conflict' });
    const winner = (await client.getExercise(projectId, exerciseId)) as { difficulty: { status: string; value?: string } };
    expect(winner.difficulty.status).toBe('recorded');
    const chosen = winner.difficulty.value as 'effortful' | 'very_hard';

    const view = await eventually(
      () => client.getExercise(projectId, exerciseId),
      (candidate) => candidate.phase === 'evaluated',
      'The enabled work was not evaluated.',
    );
    expect(view).toMatchObject({
      phase: 'evaluated',
      difficulty: { status: 'recorded', value: chosen },
      evidence: { outcome: 'partial', criteria: [{ id: 'c1', met: true }, { id: 'c2', met: false }] },
    });
    expect(providerRequests).toBe(1);

    const again = await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: chosen });
    expect(again.status).toBe('completed');
    await expectApiError(
      client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: chosen === 'effortful' ? 'easy' : 'effortful' }),
      409,
      'conflict',
    );
    expect(await eventsOf(projectId, 'exercise_evaluation_completed')).toHaveLength(1);
    expect(providerRequests).toBe(1);
  }, 90_000);

  it('skips difficulty at «Non lo so» and corrects deterministically without a provider call', async () => {
    providerScript = [];
    providerRequests = 0;
    const projectId = await createReadyProject('Dont know');
    const exerciseId = await seedExercise(projectId, openItem);

    const receipt = await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'dont_know' } });
    expect(receipt.status).toBe('accepted');
    const immediate = await client.getExercise(projectId, exerciseId);
    expect(immediate).toMatchObject({ difficulty: { status: 'skipped', reason: 'dont_know' } });
    expect(phaseOf(immediate)).not.toBe('difficulty_pending');

    const evaluated = await eventually(
      () => client.getExercise(projectId, exerciseId),
      (view) => view.phase === 'evaluated',
      'The «Non lo so» evaluation did not commit.',
    );
    expect(evaluated).toMatchObject({ evidence: { outcome: 'fail', criteria: [] } });
    expect(providerRequests).toBe(0);

    const closedExercise = await seedExercise(projectId, choiceItem);
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: closedExercise, answer: choiceAnswer });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: closedExercise, choice: 'cannot_say' });
    await expect(eventually(
      () => client.getExercise(projectId, closedExercise),
      (view) => view.phase === 'evaluated',
      'The deterministic correction did not commit.',
    )).resolves.toMatchObject({
      difficulty: { status: 'skipped', reason: 'cannot_say' },
      evidence: { outcome: 'pass' },
    });
    expect(providerRequests).toBe(0);
  }, 90_000);
  it('reports a missing instance master key rather than asking to reconnect a provider', async () => {
    const disclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'reviewer');
    if (disclosure) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    const projectId = await createReadyProject('Locked provider vault');
    const exerciseId = await seedExercise(projectId, openItem);
    await environment.killWorkers();
    const savedKey = `${environment.masterKeyFile}.saved`;
    await rename(environment.masterKeyFile, savedKey);
    try {
      await environment.startWorker();
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: openAnswer });
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      const failed = await eventually(
        () => client.getExercise(projectId, exerciseId),
        (view) => view.phase === 'error',
        'The locked credential store did not surface an error.',
      );
      expect(failed).toMatchObject({ failure: { reason: 'key_missing' } });
    } finally {
      await environment.killWorkers();
      await rename(savedKey, environment.masterKeyFile);
      await environment.startWorker();
    }
  }, 90_000);


  it('turns technical failures into an error without evidence, then retries on the same answer', async () => {
    providerRequests = 0;
    providerScript = ['server_error', 'server_error'];
    const projectId = await createReadyProject('Retry');
    const exerciseId = await seedExercise(projectId, openItem);
    const submit = await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: openAnswer });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });

    const failed = await eventually(
      () => client.getExercise(projectId, exerciseId),
      (view) => view.phase === 'error',
      'The failed cycle did not reach error.',
    );
    expect(failed).toMatchObject({ phase: 'error', failure: { reason: 'limit_reached' }, answer: openAnswer });
    expect(JSON.stringify(failed)).not.toContain('"evidence"');
    expect(providerRequests).toBe(2);
    expect(await eventsOf(projectId, 'exercise_evaluation_completed')).toHaveLength(0);

    providerScript = [];
    const retries = await Promise.all([
      client.retryExerciseEvaluation(projectId, { commandId: newCommandId(), exerciseId }),
      client.retryExerciseEvaluation(projectId, { commandId: newCommandId(), exerciseId }),
    ]);
    const first = retries[0] as { status: string; workId: string; evaluationRunId: string };
    const second = retries[1] as { workId: string; evaluationRunId: string };
    expect(first.status).toBe('accepted');
    expect(first.workId).toBe((submit as { workId: string }).workId);
    expect(first.evaluationRunId).not.toBe((submit as { evaluationRunId: string }).evaluationRunId);
    expect(second.evaluationRunId).toBe(first.evaluationRunId);

    const evaluated = await eventually(
      () => client.getExercise(projectId, exerciseId),
      (view) => view.phase === 'evaluated',
      'The retry did not evaluate.',
    );
    expect(evaluated).toMatchObject({ difficulty: { status: 'recorded', value: 'easy' }, answer: openAnswer });
    expect(providerRequests).toBe(3);

    const retryCommandId = newCommandId();
    const afterEvaluation = await client.retryExerciseEvaluation(projectId, { commandId: retryCommandId, exerciseId });
    expect(afterEvaluation.status).toBe('completed');
    await expect(client.retryExerciseEvaluation(projectId, { commandId: retryCommandId, exerciseId })).resolves.toEqual(afterEvaluation);
    expect(providerRequests).toBe(3);
    expect(await eventsOf(projectId, 'exercise_evaluation_completed')).toHaveLength(1);
    const savedEvaluation = await client.getExercise(projectId, exerciseId);
    await environment.restart();
    baseUrl = environment.baseUrl ?? '';
    client = clientAt();
    await expect(client.retryExerciseEvaluation(projectId, { commandId: retryCommandId, exerciseId })).resolves.toEqual(afterEvaluation);
    expect(providerRequests).toBe(3);
    expect(await eventsOf(projectId, 'exercise_evaluation_completed')).toHaveLength(1);
    await expect(client.getExercise(projectId, exerciseId)).resolves.toEqual(savedEvaluation);
  }, 120_000);

  it('waits out a certain provider rejection without resetting the cycle counters', async () => {
    providerRequests = 0;
    providerScript = ['busy'];
    const projectId = await createReadyProject('Busy provider');
    const exerciseId = await seedExercise(projectId, openItem);
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: openAnswer });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await eventually(
      () => client.getExercise(projectId, exerciseId),
      (view) => view.phase === 'evaluated',
      'The rejected call was not retried inside the cycle.',
    );
    expect(providerRequests).toBe(2);
  }, 90_000);

  it('recovers an accepted evaluation whose queue claim outlived the enqueue process', async () => {
    providerRequests = 0;
    providerScript = [];
    const reviewer = (await client.getProviderDisclosures()).find((entry) => entry.role === 'reviewer');
    if (!reviewer) throw new Error('The reviewer provider disclosure was not published.');
    await client.acknowledgeProviderDisclosure({ role: reviewer.role, disclosureId: reviewer.disclosureId });
    const projectId = await createReadyProject('Lost queue claim');
    const exerciseId = await seedExercise(projectId, openItem);
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: openAnswer });
    await environment.killWorkers();
    try {
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      const work = await database.pool.query<{ id: string }>(
        `SELECT id FROM work_items WHERE exercise_id = $1 AND status = 'accepted'`,
        [exerciseId],
      );
      const workId = work.rows[0]?.id;
      if (!workId) throw new Error('No accepted evaluation work.');
      // Reproduce a crash after the durable claim and before the queue message was persisted.
      await database.pool.query(`DELETE FROM pgboss.job WHERE name = 'exercise.evaluate' AND data->>'workId' = $1`, [workId]);
      await database.pool.query('UPDATE work_items SET queued_at = now() WHERE id = $1', [workId]);
    } finally {
      await environment.startWorker();
    }
    const recovered = await eventually(
      () => client.getExercise(projectId, exerciseId),
      (view) => view.phase === 'evaluated',
      'The evaluation with a lost queue message was not recovered.',
      8_000,
    );
    expect(recovered).toMatchObject({ evidence: { outcome: 'partial' } });
    expect(providerRequests).toBe(1);
  }, 120_000);

  it('recovers a stored output after a crash without a new provider call and commits once', async () => {
    providerRequests = 0;
    providerScript = [];
    const originalReviewer = (await client.listModelConfigurations()).find((entry) => entry.role === 'reviewer');
    if (!originalReviewer) throw new Error('Missing reviewer configuration.');
    const initialDisclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'reviewer');
    if (initialDisclosure) await client.acknowledgeProviderDisclosure({ role: initialDisclosure.role, disclosureId: initialDisclosure.disclosureId });
    const projectId = await createReadyProject('Crash recovery');
    const exerciseId = await seedExercise(projectId, openItem);
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: openAnswer });

    // The commit needs the project row: holding it keeps the worker between "received" and "commit".
    const blocker = await database.pool.connect();
    try {
      const release = holdNextProviderResponse();
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await eventually(async () => providerRequests, (count) => count === 1, 'The worker did not call the provider.');
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
      release();
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      await environment.killWorkers();
      await blocker.query('ROLLBACK');
    } finally {
      blocker.release();
    }
    await expect(client.getExercise(projectId, exerciseId)).resolves.toMatchObject({ phase: 'evaluating' });
    // An open evaluation must retain its received output through retention and recovery.
    await database.pool.query(
      `UPDATE provider_attempts SET completed_at = $2
       WHERE evaluation_run_id = (SELECT cycle_id FROM work_items WHERE exercise_id = $1)`,
      [exerciseId, new Date(environment.clock.now().getTime() - 91 * 86_400_000)],
    );
    expect(JSON.parse(await environment.runCli(['retention', 'apply']))).toEqual({ expiredAttempts: 0 });
    await client.configureModel({
      role: 'reviewer', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local',
      model: 'replacement-model', endpointCredentialId, apiKeyCredentialId: null,
      parameters: { reasoningEffort: 'high' },
    });
    const savedKey = `${environment.masterKeyFile}.saved`;
    await rename(environment.masterKeyFile, savedKey);
    try {
      await environment.startWorker();
      const recovered = await eventually(
        () => client.getExercise(projectId, exerciseId),
        (view) => view.phase === 'evaluated',
        'The recovered output was not committed without the master key.',
      );
      expect(recovered).toMatchObject({ evidence: { outcome: 'partial' } });
      expect(providerRequests).toBe(1);
      expect(await eventsOf(projectId, 'exercise_evaluation_completed')).toHaveLength(1);
      const evidence = await database.pool.query<{ reviewer_version: string }>(
        'SELECT reviewer_version FROM exercise_evidences WHERE exercise_id = $1', [exerciseId],
      );
      expect(evidence.rows[0]?.reviewer_version).toContain(originalReviewer.modelConfigId.slice(0, 12));
      expect(JSON.parse(await environment.runCli(['retention', 'apply']))).toEqual({ expiredAttempts: 1 });
      expect(await client.getExercise(projectId, exerciseId)).toEqual(recovered);
    } finally {
      await environment.killWorkers();
      await rename(savedKey, environment.masterKeyFile);
      await client.configureModel({
        role: 'reviewer', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local',
        model: originalReviewer.model, endpointCredentialId, apiKeyCredentialId: null,
        parameters: { reasoningEffort: 'high' },
      });
      const reviewer = (await client.getProviderDisclosures()).find((entry) => entry.role === 'reviewer');
      if (reviewer) await client.acknowledgeProviderDisclosure({ role: reviewer.role, disclosureId: reviewer.disclosureId });
      await environment.startWorker();
    }
  }, 120_000);

  it('discards a late result from a superseded possession token', async () => {
    providerRequests = 0;
    providerScript = [];
    const projectId = await createReadyProject('Superseded token');
    const exerciseId = await seedExercise(projectId, openItem);
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: openAnswer });

    const blocker = await database.pool.connect();
    try {
      const release = holdNextProviderResponse();
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await eventually(async () => providerRequests, (count) => count === 1, 'The first worker did not call the provider.');
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
      release();
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      // A second worker takes the work over (new possession token) while the first still holds its result.
      await environment.startWorker();
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      await blocker.query('ROLLBACK');
    } finally {
      blocker.release();
    }
    await eventually(
      () => client.getExercise(projectId, exerciseId),
      (view) => view.phase === 'evaluated',
      'The current holder did not commit.',
    );
    expect(providerRequests).toBe(1);
    expect(await eventsOf(projectId, 'exercise_evaluation_completed')).toHaveLength(1);
    await expect(client.getExercise(projectId, exerciseId)).resolves.toMatchObject({ phase: 'evaluated' });
    await environment.killWorkers();
    await environment.startWorker();
  }, 120_000);

  it('returns command_id_reused for concurrent reuse across projects', async () => {
    const projectA = await createReadyProject('Command collision A');
    const projectB = await createReadyProject('Command collision B');
    const exerciseA = await seedExercise(projectA, choiceItem);
    const exerciseB = await seedExercise(projectB, choiceItem);
    const commandId = newCommandId();
    const blocker = await database.pool.connect();
    let results: PromiseSettledResult<unknown>[];
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE commands IN SHARE MODE');
      const pending = Promise.allSettled([
        client.submitExerciseAnswer(projectA, { commandId, exerciseId: exerciseA, answer: choiceAnswer }),
        client.submitExerciseAnswer(projectB, { commandId, exerciseId: exerciseB, answer: choiceAnswer }),
      ]);
      await eventually(async () => {
        const result = await database.pool.query<{ count: string }>(
          `SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        return Number(result.rows[0]?.count ?? 0);
      }, (count) => count >= 2, 'Both concurrent commands did not reach the lock barrier.');
      await blocker.query('COMMIT');
      results = await pending;
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(rejected?.reason).toMatchObject({ status: 409, code: 'command_id_reused' });
  }, 90_000);

  it('reserves the learner budget atomically across projects without serialising their jobs', async () => {
    providerRequests = 0;
    providerScript = [];
    const projectA = await createReadyProject('Budget A');
    const projectB = await createReadyProject('Budget B');

    // A slow evaluation in project A (provider call in flight) must not hold up project B.
    const exerciseA = await seedExercise(projectA, openItem);
    await client.submitExerciseAnswer(projectA, { commandId: newCommandId(), exerciseId: exerciseA, answer: openAnswer });
    const release = holdNextProviderResponse();
    await client.closeExerciseDifficulty(projectA, { commandId: newCommandId(), exerciseId: exerciseA, choice: 'easy' });
    await eventually(async () => providerRequests, (count) => count === 1, 'Project A did not reach the provider.');

    const exerciseB = await seedExercise(projectB, choiceItem);
    const startedAt = Date.now();
    await client.submitExerciseAnswer(projectB, { commandId: newCommandId(), exerciseId: exerciseB, answer: choiceAnswer });
    await client.closeExerciseDifficulty(projectB, { commandId: newCommandId(), exerciseId: exerciseB, choice: 'easy' });
    await eventually(
      () => client.getExercise(projectB, exerciseB),
      (view) => view.phase === 'evaluated',
      'Project B was held up by project A.',
    );
    expect(Date.now() - startedAt).toBeLessThan(15_000);
    await expect(client.getExercise(projectA, exerciseA)).resolves.toMatchObject({ phase: 'evaluating' });

    const day = '2026-03-14';
    const attempts = await Promise.allSettled(
      Array.from({ length: 10 }, (_, index) => client.reserveReviewBudget(index % 2 === 0 ? projectA : projectB, {
        commandId: newCommandId(),
        day,
        seconds: 100,
      })),
    );
    const granted = attempts.filter((attempt) => attempt.status === 'fulfilled');
    const refused = attempts.filter((attempt): attempt is PromiseRejectedResult => attempt.status === 'rejected');
    expect(granted).toHaveLength(6);
    expect(refused).toHaveLength(4);
    for (const attempt of refused) expect(attempt.reason).toMatchObject({ status: 409, code: 'conflict' });
    expect(refused[0]?.reason).toBeInstanceOf(MentatApiError);

    const reserved = [...await eventsOf(projectA, 'review_budget_reserved'), ...await eventsOf(projectB, 'review_budget_reserved')];
    expect(reserved).toHaveLength(6);
    const totals = reserved.map((event) => (event.data as { reservedSeconds: number }).reservedSeconds).sort((a, b) => a - b);
    expect(totals).toEqual([100, 200, 300, 400, 500, 600]);

    // The same command repeated returns its receipt instead of reserving twice.
    const repeatId = newCommandId();
    const otherDay = await client.reserveReviewBudget(projectA, { commandId: repeatId, day: '2026-03-15', seconds: 600 });
    await expect(client.reserveReviewBudget(projectA, { commandId: repeatId, day: '2026-03-15', seconds: 600 })).resolves.toEqual(otherDay);
    expect(await eventsOf(projectA, 'review_budget_reserved')).toHaveLength(
      reserved.filter((event) => (event.data as { projectId: string }).projectId === projectA).length + 1,
    );

    release();
    await eventually(
      () => client.getExercise(projectA, exerciseA),
      (view) => view.phase === 'evaluated',
      'Project A did not finish after its provider call.',
    );
  }, 120_000);
});
