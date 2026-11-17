// Acceptance tests written by the orchestrator BEFORE the implementation of E06.
// Public API only (commands, exercise view, project snapshot, event history) with a controlled provider.
// The implementer may change them, but every change is compared against the saved original and must be justified.
//
// Assumption to adapt (and log) if the contract differs: background preparations appear in the same public
// `snapshot.exercisePreparations` list used by the explicit `prepareExercise` command of E04/E05.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
let projectId = '';
const providerCalls: string[] = [];
let endpointCredentialId = '';
const performanceId = crypto.randomUUID();

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

// The generator returns a valid item for whatever target and level it is asked for.
const itemFor = (targetId: string, level: number, sequence: number) => level === 1
  ? { itemId: `e06-${targetId}-l1-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
      level: 1, type: 'multiple_choice', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
      options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }, { id: 'o3', text: 'CROSS JOIN', correct: false }],
      estimatedDurationSeconds: 45, version: 1, status: 'draft' }
  : { itemId: `e06-${targetId}-l2-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
      level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
      ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
      estimatedDurationSeconds: 45, version: 1, status: 'draft' };
let generated = 0;
let lastItem: object = {};

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 40_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(100);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

describe('E06 acceptance: available nodes prepare their pool without being asked', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[] };
        const name = input.tools.some((tool) => tool.function.name === 'exercise') ? 'exercise' : input.tools[0]!.function.name;
        providerCalls.push(name);
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [
            { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
            { id: 'subqueries', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
          ],
          targets: [
            { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
            { id: 't2', conceptId: 'subqueries', revision: '1', statement: 'Spiegare una sottoquery', requiredLevel: 2 },
          ],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subqueries'] }],
        };
        else if (name === 'submit_exercise_draft') {
          // The request names the target and level being prepared; answer with a matching fresh item.
          const targetId = body.includes('"t2"') || body.includes('Spiegare una sottoquery') ? 't2' : 't1';
          const level = /"level"\s*:\s*1|livello 1|level 1/i.test(body) ? 1 : 2;
          lastItem = itemFor(targetId, level, ++generated);
          output = { item: lastItem };
        }
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: lastItem };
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
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e06@example.test', password: 'a-long-e06-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }

    const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    projectId = project.projectId;
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap?.status === 'proposed' || snapshot.roadmap?.status === 'failed', 'Roadmap was not proposed.');
    expect(proposed.roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('prepares the first node in background after approval, lowest level first, and leaves locked nodes alone', async () => {
    // Nobody called prepareExercise: approving the roadmap is enough.
    const prepared = await eventually(() => client.getProject(projectId),
      (snapshot) => (snapshot.exercisePreparations ?? []).filter((entry) => entry.targetId === 't1' && entry.status === 'admitted').length >= 2,
      'Background preparation did not admit items for the available node.', 120_000);
    const entries = prepared.exercisePreparations ?? [];
    const forFirstNode = entries.filter((entry) => entry.targetId === 't1');
    // Low levels come first: a level 1 item exists by the time anything else is admitted.
    expect(forFirstNode.some((entry) => entry.level === 1)).toBe(true);
    // The node behind an unmet prerequisite is not prepared yet.
    expect(entries.filter((entry) => entry.targetId === 't2')).toEqual([]);
    // No preparation appears twice.
    const keys = entries.map((entry) => entry.preparationId ?? `${entry.targetId}:${entry.level}:${entry.itemId}`);
    expect(new Set(keys).size).toBe(keys.length);
  }, 180_000);

  it('does not start the same background work again when nothing changed', async () => {
    const settled = await eventually(() => client.getProject(projectId),
      (snapshot) => (snapshot.exercisePreparations ?? []).every((entry) => entry.status !== 'pending') && (snapshot.exercisePreparations ?? []).length > 0,
      'Background preparation never settled.', 120_000);
    const calls = providerCalls.length;
    const count = settled.exercisePreparations?.length ?? 0;
    // Reading the project again and waiting must not trigger more generation.
    await delay(4_000);
    const later = await client.getProject(projectId);
    expect(later.exercisePreparations?.length ?? 0).toBe(count);
    expect(providerCalls.length).toBe(calls);
  }, 180_000);
});
