// L3POOL: a preparation ends before pg-boss expires its job. Its time runs from the delivery, also while it waits for a worker place,
// and every call it makes, the chat summary's included, gets as total limit what remains before the expiry less the commit margin.
// Real Postgres and worker places; the time of the job is a controlled clock; the provider is a local server that answers at once.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '@mentat/db';
import { CredentialVault } from '@mentat/secrets/vault';
import { MentatClient, newCommandId } from '../../../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../../packages/testing/src/index';
import { runPreparationDelivery } from './exercise-preparation';
import { WorkerSlots } from './worker-slots';

let environment: TestEnvironment;
let database: DatabaseConnection;
let server: Server;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();
/** The calls the provider received, by tool name. */
const requests: string[] = [];
/** The two projects of the cases, each with an approved roadmap, an active node and one learner message to summarize. */
const projects: string[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const item = (itemId: string, targetId: string) => ({
  itemId, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice',
  prompt: 'Quale join conserva le righe di sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }, { id: 'o3', text: 'CROSS JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
});

/** Waits for a fact of the worker in a hook, where `expect.poll` is not available: up to 60 s, every 100 ms. */
async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string): Promise<T> {
  for (let tries = 0; tries < 600; tries++) {
    const value = await read();
    if (ready(value)) return value;
    await delay(100);
  }
  throw new Error(message);
}

async function projectWithChat(): Promise<string> {
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Scadenza', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await until(() => client.getProject(projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await until(() => client.getProject(projectId), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  return projectId;
}

/** A preparation accepted and never handed to a worker: the test delivers it. */
async function acceptedPreparation(projectId: string): Promise<string> {
  const receipt = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 'ta', level: 1 });
  return receipt.workId!;
}

/**
 * Delivers a preparation to a single worker place that another job holds: the clock of the job advances by `waitMs` while the
 * preparation waits for the place, then the place is released.
 */
async function deliverAfterWait(workId: string, waitMs: number): Promise<void> {
  const slots = new WorkerSlots(database, () => environment.clock.now(), { ...process.env, MENTAT_WORKER_SLOTS: '1', MENTAT_WORKER_RESERVED_INTERACTIVE: '0' });
  let elapsed = 0;
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  // Another job holds the only place; as an interactive one, it does not yield it to the accepted preparation.
  const holder = slots.run({ jobId: crypto.randomUUID(), type: 'evaluate_exercise', interactive: true }, async () => { held.resolve(); await release.promise; });
  await held.promise;
  const delivery = { id: crypto.randomUUID(), signal: new AbortController().signal, expireInSeconds: 900, data: { workId } };
  const running = runPreparationDelivery({ database, vault: new CredentialVault(database.pool, environment.masterKeyFile, () => environment.clock.now()), now: () => environment.clock.now(), monotonic: () => elapsed, slots, delivery, background: false });
  await expect.poll(async () => (await database.pool.query('SELECT 1 FROM worker_executions WHERE job_id = $1', [delivery.id])).rowCount).toBe(1);
  elapsed += waitMs;
  release.resolve();
  await holder;
  await running;
}

const preparationOf = async (workId: string) => (await database.pool.query<{ status: string; failure: string | null }>(
  'SELECT status, failure FROM exercise_preparations WHERE work_id = $1', [workId])).rows[0];
const attemptsOf = async (workId: string) => (await database.pool.query<{ role: string; status: string }>(
  'SELECT role, status FROM provider_attempts WHERE exercise_preparation_work_id = $1 ORDER BY attempt_number', [workId])).rows;

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const name = input.tools[0]!.function.name;
      requests.push(name);
      const content = input.messages.findLast((message) => message.role === 'user')!.content;
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; targetId?: string; draft?: object } : {};
      const output = name === 'propose_roadmap'
        ? { version: '1', concepts: [{ id: 'a', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 'ta', conceptId: 'a', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
            performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['a'] }] }
        : name === 'submit_exercise_draft' ? { item: item(preparation.itemId!, preparation.targetId!) }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : name === 'submit_exercise_decision' ? { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft }
        // The summary's output is not one it accepts: the preparation goes on without a summary.
        : {};
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Provider not listening');

  environment = await createTestEnvironment({ startWeb: true, startWorker: true });
  database = createDatabase(environment.databaseUrl);
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'deadline@example.test', password: 'a-long-deadline-password', birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['continuity_summary', 'summary']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) {
    await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }
  const proposed = [await projectWithChat(), await projectWithChat()];
  // From here the test is the only worker: no dispatcher hands out the pool or the preparations.
  await environment.stopWorkersGracefully();
  for (const projectId of proposed) {
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'a' });
    // One message of the learner not yet summarized: a generator asks for the chat summary before its draft.
    const session = (await database.pool.query<{ id: string; account_id: string }>(
      'SELECT s.id, p.account_id FROM learning_sessions s JOIN projects p ON p.id = s.project_id WHERE s.project_id = $1 LIMIT 1', [projectId])).rows[0]!;
    const turnId = crypto.randomUUID();
    await database.pool.query("INSERT INTO tutor_turns (id, session_id, project_id, account_id, activation_version, status, started_at, completed_at) VALUES ($1, $2, $3, $4, 1, 'completed', $5, $5)",
      [turnId, session.id, projectId, session.account_id, environment.clock.now()]);
    await database.pool.query("INSERT INTO tutor_entries (id, session_id, project_id, turn_id, seq, author, text) VALUES ($1, $2, $3, $4, 1, 'learner', 'Come funziona una LEFT JOIN?')",
      [crypto.randomUUID(), session.id, projectId, turnId]);
    projects.push(projectId);
  }
}, 180_000);

afterAll(async () => {
  await database?.pool.end();
  await environment?.close();
  if (server) { const closed = once(server, 'close'); server.close(); await closed; }
}, 60_000);

it('gives up a preparation whose wait for a place left no useful call before the expiry, without the chat summary or any call', async () => {
  const workId = await acceptedPreparation(projects[0]!);
  const before = requests.length;
  // 790 s of the 900 s pass waiting for the place: 110 s remain, 50 s once the commit margin is kept, less than the shortest useful call.
  await deliverAfterWait(workId, 790_000);
  expect(await preparationOf(workId)).toEqual({ status: 'failed', failure: 'preparation_time_exhausted' });
  expect(requests.slice(before)).toEqual([]);
  expect(await attemptsOf(workId)).toEqual([]);
});

it('still prepares a job that waited long for its place, with the calls shortened to the time left', async () => {
  const workId = await acceptedPreparation(projects[1]!);
  const before = requests.length;
  // 775 s pass waiting: 125 s remain, enough for calls of 65 s each; the configured 180 s would not fit and was the old requirement.
  await deliverAfterWait(workId, 775_000);
  expect(await preparationOf(workId)).toMatchObject({ status: 'admitted' });
  expect(requests.slice(before)).toContain('submit_summary');
  expect((await attemptsOf(workId)).map(({ role, status }) => [role, status])).toEqual([['exercise_generator', 'received'], ['solver', 'received'], ['exercise_generator', 'received']]);
});
