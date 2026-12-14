// L3POOL: a preparation ends before pg-boss expires its job. Its time runs from the delivery, also while it waits for a worker place,
// and every call it makes, the chat summary's included, gets as total limit what remains before the expiry less the commit margin.
// Real Postgres and worker places; the time of the job is a controlled clock, which the provider double moves on as a call of
// production would last; the provider answers at once.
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
/** One project with a learner message to summarize, then the projects without chat; each has an approved roadmap and an active node. */
const projects: { chat: string; plain: string[] } = { chat: '', plain: [] };

/** The clock of the job, in milliseconds since its delivery. */
let elapsed = 0;
/** When a call reaches the provider, the clock moves to the instant it ends, as the call lasted in production. */
const callEnds = new Map<string, number>();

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

async function proposedProject(): Promise<string> {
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
 * preparation waits for the place, then the place is released. With `readingMs`, every later reading of the clock finds that much
 * more time gone, as the steps of the preparation take their time.
 */
async function deliverAfterWait(workId: string, waitMs: number, readingMs = 0): Promise<void> {
  const slots = new WorkerSlots(database, () => environment.clock.now(), { ...process.env, MENTAT_WORKER_SLOTS: '1', MENTAT_WORKER_RESERVED_INTERACTIVE: '0' });
  elapsed = 0;
  let step = 0;
  const monotonic = () => { const now = elapsed; elapsed += step; return now; };
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  // Another job holds the only place; as an interactive one, it does not yield it to the accepted preparation.
  const holder = slots.run({ jobId: crypto.randomUUID(), type: 'evaluate_exercise', interactive: true }, async () => { held.resolve(); await release.promise; });
  await held.promise;
  const delivery = { id: crypto.randomUUID(), signal: new AbortController().signal, expireInSeconds: 900, data: { workId } };
  const running = runPreparationDelivery({ database, vault: new CredentialVault(database.pool, environment.masterKeyFile, () => environment.clock.now()), now: () => environment.clock.now(), monotonic, slots, delivery, background: false });
  await expect.poll(async () => (await database.pool.query('SELECT 1 FROM worker_executions WHERE job_id = $1', [delivery.id])).rowCount).toBe(1);
  elapsed += waitMs;
  step = readingMs;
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
      const end = callEnds.get(name);
      if (end !== undefined) elapsed = end;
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
  const proposed = [await proposedProject(), await proposedProject(), await proposedProject(), await proposedProject()];
  // From here the test is the only worker: no dispatcher hands out the pool or the preparations.
  await environment.stopWorkersGracefully();
  for (const projectId of proposed) {
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'a' });
  }
  // One message of the learner not yet summarized in the first project: its generator asks for the chat summary before the draft.
  const [chat, ...plain] = proposed as [string, ...string[]];
  const session = (await database.pool.query<{ id: string; account_id: string }>(
    'SELECT s.id, p.account_id FROM learning_sessions s JOIN projects p ON p.id = s.project_id WHERE s.project_id = $1 LIMIT 1', [chat])).rows[0]!;
  const turnId = crypto.randomUUID();
  await database.pool.query("INSERT INTO tutor_turns (id, session_id, project_id, account_id, activation_version, status, started_at, completed_at) VALUES ($1, $2, $3, $4, 1, 'completed', $5, $5)",
    [turnId, session.id, chat, session.account_id, environment.clock.now()]);
  await database.pool.query("INSERT INTO tutor_entries (id, session_id, project_id, turn_id, seq, author, text) VALUES ($1, $2, $3, $4, 1, 'learner', 'Come funziona una LEFT JOIN?')",
    [crypto.randomUUID(), session.id, chat, turnId]);
  projects.chat = chat;
  projects.plain = plain;
}, 180_000);

afterAll(async () => {
  await database?.pool.end();
  await environment?.close();
  if (server) { const closed = once(server, 'close'); server.close(); await closed; }
}, 60_000);

it('gives up a preparation whose wait for a place left no useful call before the expiry, without the chat summary or any call', async () => {
  const workId = await acceptedPreparation(projects.chat);
  const before = requests.length;
  // 815 s of the 900 s pass waiting for the place: 85 s remain, 25 s once the commit margin is kept, less than the shortest useful call.
  await deliverAfterWait(workId, 815_000);
  expect(await preparationOf(workId)).toEqual({ status: 'failed', failure: 'preparation_time_exhausted' });
  expect(requests.slice(before)).toEqual([]);
  expect(await attemptsOf(workId)).toEqual([]);
});

it('admits the preparation of production that waited 776 s for its place, with the durations its calls had', async () => {
  const workId = await acceptedPreparation(projects.plain[0]!);
  const before = requests.length;
  // Draft from 776.17 s for 21.88 s, solver from 798.33 s for 4.38 s, decision from 802.98 s for 20.48 s, commit at 824.46 s.
  callEnds.set('submit_exercise_draft', 798_330).set('submit_solver_feedback', 802_980).set('submit_exercise_decision', 824_460);
  try {
    await deliverAfterWait(workId, 776_170);
  } finally { callEnds.clear(); }
  expect(await preparationOf(workId)).toMatchObject({ status: 'admitted' });
  expect(requests.slice(before)).toEqual(['submit_exercise_draft', 'submit_solver_feedback', 'submit_exercise_decision']);
});

it('stops between two calls when the time left after the draft is less than the shortest useful call', async () => {
  const workId = await acceptedPreparation(projects.plain[1]!);
  const before = requests.length;
  // The draft ends at 812 s: 88 s remain, 28 s once the commit margin is kept; the solver is not called.
  callEnds.set('submit_exercise_draft', 812_000);
  try {
    await deliverAfterWait(workId, 776_170);
  } finally { callEnds.clear(); }
  expect(await preparationOf(workId)).toEqual({ status: 'failed', failure: 'preparation_time_exhausted' });
  expect(requests.slice(before)).toEqual(['submit_exercise_draft']);
  expect((await attemptsOf(workId)).map(({ role, status }) => [role, status])).toEqual([['exercise_generator', 'received']]);
});

it('takes the ceiling again at the boundary of the call, after the credentials and the insert of the attempt', async () => {
  const workId = await acceptedPreparation(projects.plain[2]!);
  const before = requests.length;
  // 805 s pass waiting: the first reading leaves 35 s of useful call; the next, 10 s later at the boundary of the call, 25 s.
  await deliverAfterWait(workId, 805_000, 10_000);
  expect(await preparationOf(workId)).toEqual({ status: 'failed', failure: 'preparation_time_exhausted' });
  expect(requests.slice(before)).toEqual([]);
  // The call not sent leaves no attempt.
  expect(await attemptsOf(workId)).toEqual([]);
});
