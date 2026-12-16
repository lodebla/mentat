// Regression tests for the E11 review findings 1 and 2: the clarification must reach only the provider the learner
// accepted, and it must not run, nor be applied, for a deactivated account.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { askExerciseClarification, createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

const email = 'fixec@example.test';
const password = 'a-long-fixec-password';
const performanceId = crypto.randomUUID();
const openItem = {
  itemId: 'fixec-open', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
  level: 2, type: 'open_short', prompt: 'Perché una LEFT JOIN può restituire valori NULL nelle colonne di destra?',
  artifacts: [{ type: 'text', goal: 'Materiale testuale: clienti {id: 1}; tabella ordini vuota.' }],
  referenceAnswer: 'Perché conserva le righe di sinistra anche senza corrispondenza e riempie con NULL le colonne di destra.',
  evaluation: { criteria: [{ id: 'c1', text: 'Dice che le righe di sinistra sono conservate', measurement: 'recall' }, { id: 'c2', text: 'Collega i NULL alla mancata corrispondenza', measurement: 'recall' }] },
  estimatedDurationSeconds: 90, version: 1, status: 'draft',
};

let itemToPrepare = openItem;

interface Provider { readonly server: Server; readonly url: string; explanations: number; readonly byModel: Record<string, number>; hold: PromiseWithResolvers<void> | null; arrived: PromiseWithResolvers<void> | null }

async function startProvider(): Promise<Provider> {
  const provider: Provider = { server: undefined as unknown as Server, url: '', explanations: 0, byModel: {}, hold: null, arrived: null };
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      void (async () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[] };
        const name = input.tools.some((tool) => tool.function.name === 'exercise') ? 'exercise' : input.tools[0]!.function.name;
        if (name === 'explain') {
          provider.explanations++;
          provider.byModel[input.model] = (provider.byModel[input.model] ?? 0) + 1;
          provider.arrived?.resolve();
          if (provider.hold) await provider.hold.promise;
        }
        const output = name === 'propose_roadmap' ? {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        }
          : name === 'submit_exercise_draft' ? { item: itemToPrepare }
            : name === 'submit_solver_feedback' ? { answer: openItem.referenceAnswer, assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
              : name === 'explain' ? { conceptId: 'joins', intent: 'Chiarire il testo', presentation: { message: `Chiarimento numero ${provider.explanations}: le colonne di destra sono quelle della tabella ordini.` } }
                : { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: itemToPrepare };
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
        response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
        response.end('data: [DONE]\n\n');
      })();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Provider not listening');
  return Object.assign(provider, { server, url: `http://127.0.0.1:${address.port}/v1` });
}

let environment: TestEnvironment;
let database: ReturnType<typeof createDatabase>;
let client: MentatClient;
let cookie = '';
let projectId = '';
let accountId = '';
let provider: Provider;
let endpoint = '';

function connect(): void {
  cookie = '';
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
}

// «Tutor A» and «Tutor B» share the endpoint but are different configurations with different disclosures.
const tutorConfiguration = (model: 'tutor' | 'tutor-b') => ({
  role: 'tutor' as const, provider: 'openai-compatible' as const, api: 'openai-completions' as const, accessMode: 'local' as const,
  model, endpointCredentialId: endpoint, apiKeyCredentialId: null, parameters: {},
});

async function clarificationRow(clarificationId: string) {
  return (await database.pool.query<{ status: string; explanation: string | null }>('SELECT status, explanation FROM exercise_clarifications WHERE id = $1', [clarificationId])).rows[0];
}

async function administerFresh(itemId: string): Promise<string> {
  itemToPrepare = { ...openItem, itemId };
  await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.some((entry) => entry.itemId === itemId && entry.status === 'admitted'), { timeout: 90_000 }).toBe(true);
  return administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
}

async function reactivateAndRestart(): Promise<void> {
  await database.pool.query('UPDATE accounts SET deactivated_at = NULL WHERE id = $1', [accountId]);
  await environment.restart();
  connect();
  await client.login({ identifier: email, password });
}

async function reactivateInPlace(): Promise<void> {
  expect(await environment.runCli(['reactivate-account', '--email', email])).toBe('Account reactivated.');
  connect();
  await client.login({ identifier: email, password });
}


async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(100);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}
describe('E11 review: clarification authorization and account lifecycle', () => {
  beforeAll(async () => {
    provider = await startProvider();
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    database = createDatabase(environment.databaseUrl);
    connect();
    await client.bootstrap({ code: await createBootstrapCode(environment), email, password, birthYear: 1990 });
    accountId = (await database.pool.query<{ id: string }>('SELECT id FROM accounts WHERE email = $1', [email])).rows[0]!.id;
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${provider.url}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    endpoint = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId: endpoint, apiKeyCredentialId: null, parameters: {} });
    }
    await client.configureModel(tutorConfiguration('tutor'));
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });

    const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    projectId = project.projectId;
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap?.status === 'proposed' || snapshot.roadmap?.status === 'failed', 'Roadmap was not proposed.');
    expect(proposed.roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    // A valid level 1 pass: the next study exercise of «t1» is an open question of level 2.
    await seedStudyPass(environment.databaseUrl, { projectId, targetId: 't1' });
  }, 180_000);

  // A failed test must not leave the account deactivated for the next one.
  beforeEach(async () => {
    const deactivated = await database.pool.query('SELECT 1 FROM accounts WHERE id = $1 AND deactivated_at IS NOT NULL', [accountId]);
    if (deactivated.rowCount) await reactivateAndRestart();
  }, 120_000);

  afterAll(async () => {
    provider?.hold?.resolve();
    await database?.pool.end();
    await environment?.close();
    if (provider?.server) { const closed = once(provider.server, 'close'); provider.server.close(); await closed; }
  }, 60_000);

  it('sends the clarification only to the configuration it started with, even if the Tutor is reconfigured meanwhile', async () => {
    const exerciseId = await administerFresh('fixec-authorization');
    const before = { a: provider.byModel.tutor ?? 0, b: provider.byModel['tutor-b'] ?? 0 };
    // Hold the endpoint lookup: the process has read the Tutor configuration and sent nothing yet when the administrator switches the Tutor.
    const hold = await database.pool.connect();
    let switched: Promise<unknown> = Promise.resolve();
    try {
      await hold.query('BEGIN');
      await hold.query('LOCK TABLE secret_credentials IN ACCESS EXCLUSIVE MODE');
      await client.askExerciseClarification(projectId, { commandId: newCommandId(), exerciseId, question: 'Cosa intendi per colonne di destra?', draft: '' });
      await expect.poll(async () => (await database.pool.query(
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%FROM secret_credentials WHERE id%FOR SHARE%' AND pid <> pg_backend_pid()`,
      )).rowCount, { timeout: 60_000 }).toBeGreaterThan(0);
      switched = client.configureModel(tutorConfiguration('tutor-b'));
      // Without protection the switch lands now; with it, it waits for the request in flight.
      await Promise.race([switched.catch(() => undefined), delay(2_000)]);
    } finally {
      await hold.query('ROLLBACK');
      hold.release();
    }
    try {
      await expect.poll(async () => {
        const view = await client.getExercise(projectId, exerciseId);
        return view.phase === 'awaiting_answer' ? view.clarifications?.[0]?.status : view.phase;
      }, { timeout: 90_000 }).not.toBe('pending');
      await switched;
      // The Tutor round started with configuration A is never sent to B.
      expect((provider.byModel['tutor-b'] ?? 0) - before.b).toBe(0);
      expect((provider.byModel.tutor ?? 0) - before.a).toBe(1);
    } finally {
      // Restore A (same immutable content) for the following tests.
      await switched.catch(() => undefined);
      await client.configureModel(tutorConfiguration('tutor'));
    }
  }, 240_000);

  it('does not run a pending clarification of a deactivated account at recovery, and runs it once the account is eligible again', async () => {
    const exerciseId = await administerFresh('fixec-recovery');
    const before = provider.explanations;
    // Stored as pending, then the process stops before sending it and the account is deactivated.
    const asked = await askExerciseClarification(database.pool, { accountId, projectId, commandId: newCommandId(), exerciseId, question: 'E se la tabella di destra è vuota?', draft: '', now: new Date() });
    const clarificationId = asked.clarificationId!;
    await client.updateAccount(accountId, { active: false });
    await environment.restart();
    connect();
    // Recovery runs at start: give it time to (wrongly) pick the round up.
    await delay(2_000);
    expect(await clarificationRow(clarificationId)).toMatchObject({ status: 'pending', explanation: null });
    expect(provider.explanations).toBe(before);
    await reactivateInPlace();
    await expect.poll(async () => (await clarificationRow(clarificationId))?.status, { timeout: 90_000 }).toBe('explained');
    expect(provider.explanations).toBe(before + 1);
  }, 240_000);

  it('does not apply the explanation of a round whose account was deactivated while the model was answering', async () => {
    const exerciseId = await administerFresh('fixec-in-flight');
    const before = provider.explanations;
    provider.hold = Promise.withResolvers<void>();
    provider.arrived = Promise.withResolvers<void>();
    const receipt = await client.askExerciseClarification(projectId, { commandId: newCommandId(), exerciseId, question: 'Cosa sono le colonne di sinistra?', draft: '' });
    const clarificationId = receipt.refs.clarificationId!;
    await provider.arrived.promise;
    await client.updateAccount(accountId, { active: false });
    provider.hold.resolve();
    provider.hold = null;
    await expect.poll(async () => (await clarificationRow(clarificationId))?.status, { timeout: 90_000 }).not.toBe('running');
    expect(await clarificationRow(clarificationId)).toMatchObject({ status: 'pending', explanation: null });
    const answered = await database.pool.query("SELECT 1 FROM project_events WHERE event_type = 'exercise_clarification_answered' AND refs ->> 'clarificationId' = $1", [clarificationId]);
    expect(answered.rowCount).toBe(0);
    await reactivateInPlace();
    await expect.poll(async () => (await clarificationRow(clarificationId))?.status, { timeout: 90_000 }).toBe('explained');
    expect(provider.explanations).toBe(before + 2);
  }, 240_000);
});
