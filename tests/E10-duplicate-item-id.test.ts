// A preparation whose generated item has an id already admitted in the project is refused with `duplicate_item_id`. A fixture that
// answers every draft with one fixed id therefore lets only the first preparation of a project succeed: the others (explicit or
// scheduled by the exercise pools in the background) fail depending on completion order. The real generator receives the id to use
// with each request, and a fixture must return it.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const performanceId = crypto.randomUUID();
const FIXED_ID = 'fixture-fixed-id';
let fixedIds = true;

let environment: TestEnvironment;
let provider: Server;
let client: MentatClient;
let cookie = '';

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

interface ChatMessage { role: string; content: string | { text?: string }[] }
const requested = (body: string): { itemId?: string; draft?: object } => {
  const parsed: { messages: ChatMessage[] } = JSON.parse(body);
  const content = parsed.messages.findLast((message) => message.role === 'user')?.content ?? '';
  return JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join(''));
};

const item = {
  knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe di sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN' }, { id: 'o2', text: 'INNER JOIN' }], correctOptionIds: ['o1'],
  artifacts: [], estimatedDurationSeconds: 30, version: 1, status: 'draft',
};

beforeAll(async () => {
  provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input: { model: string; tools: { function: { name: string } }[] } = JSON.parse(body);
      const name = input.tools[0]!.function.name;
      let output: unknown;
      if (name === 'propose_roadmap') output = {
        version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      };
      else if (name === 'submit_exercise_draft') output = { item: { ...item, itemId: fixedIds ? FIXED_ID : requested(body).itemId } };
      else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: requested(body).draft };
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
  environment = await createTestEnvironment({ startWeb: true, startWorker: true });
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e10-duplicate@example.test', password: 'a-long-e10-duplicate-password', birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
}, 180_000);

afterAll(async () => {
  await environment?.close();
  if (provider?.listening) { const closed = once(provider, 'close'); provider.closeAllConnections(); provider.close(); await closed; }
}, 60_000);

describe('E10 fixtures: one item id per preparation', () => {
  it('refuses a second preparation that returns an id already admitted, and admits one that returns the id it was given', async () => {
    const project = await client.createProject({ commandId: newCommandId(), topic: 'Duplicate ids', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    const projectId = project.projectId;
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    const preparations = async () => (await client.getProject(projectId)).exercisePreparations ?? [];

    // Whatever completes first (the explicit request or a pool preparation scheduled in the background) takes the fixed id.
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await expect.poll(async () => (await preparations()).some((entry) => entry.itemId === FIXED_ID && entry.status === 'admitted'), { timeout: 60_000 }).toBe(true);

    // From then on every new preparation answered with the same id fails, and the learner's request ends in a failure.
    const second = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await expect.poll(async () => (await preparations()).find((entry) => entry.workId === second.workId)?.status, { timeout: 60_000 }).not.toBe('pending');
    expect((await preparations()).find((entry) => entry.workId === second.workId)).toMatchObject({ status: 'failed', failure: 'duplicate_item_id', itemId: null });

    // With the id of the request every preparation is admitted.
    fixedIds = false;
    const third = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await expect.poll(async () => (await preparations()).find((entry) => entry.workId === third.workId)?.status, { timeout: 60_000 }).toBe('admitted');
    expect((await preparations()).find((entry) => entry.workId === third.workId)?.itemId).not.toBe(FIXED_ID);
  }, 240_000);
});
