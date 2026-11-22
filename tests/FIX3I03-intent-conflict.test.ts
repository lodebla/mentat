// FIX3I03 (review of FIX2I03): a preparation held for one intent refuses a Tutor action with another one *before* the action is accepted,
// and tells the Tutor why, so the same turn can choose another action instead of failing.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let database: DatabaseConnection;
let cookie = '';
const performanceId = crypto.randomUUID();
const tutorScript: { name: string; args: object }[] = [];
const tutorInputs: string[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

let generated = 0;
const itemFor = (targetId: string) => {
  generated += 1;
  return { itemId: `fix3i03-${targetId}-${generated}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
    level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${generated})`,
    ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft' };
};

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(100);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

describe('FIX3I03: a Tutor exercise that meets a preparation held for another intent is refused with a reason the Tutor can act on', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { type: string; text?: string }[] }[] };
        let name = input.tools[0]!.function.name;
        const content = input.messages.findLast((message) => message.role === 'user')!.content;
        const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision' ? JSON.parse(text) as { targetId?: string; draft?: object } : {};
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        };
        else if (input.model === 'tutor') {
          tutorInputs.push(JSON.stringify(input.messages));
          const next = tutorScript.shift() ?? { name: 'ask', args: { conceptId: 'joins', intent: 'Verificare', presentation: { message: 'Cosa ricordi?' }, response: { kind: 'free_text' } } };
          name = next.name;
          output = next.args;
        }
        else if (name === 'submit_exercise_draft') output = { item: itemFor(preparation.targetId ?? 't1') };
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fix3i03@example.test', password: 'a-long-fix3i03-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.closeAllConnections(); server.close(); await closed; }
  }, 60_000);

  it('answers a Tutor exercise with a quoted request, on a preparation held by a direct command, with a reason: the turn ends with the next action, not failed', async () => {
    const id = (await client.createProject({ commandId: newCommandId(), topic: 'Conflitto di intento', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } })).projectId;
    await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
    await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
    // With no worker running, the preparation the direct command asks for stays pending and holds its continuation.
    await environment.stopWorkersGracefully();
    await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    expect((await client.administerExercise(id, { commandId: newCommandId(), targetId: 't1', level: 2 })).status).toBe('accepted');

    const asked = { conceptId: 'joins', knowledgeTarget: 't1', level: 2, intent: 'Verificare', presentation: { message: 'Una prova.' }, learnerRequest: { kind: 'less_load', quote: 'qualcosa di più leggero' } };
    tutorScript.push({ name: 'exercise', args: asked });
    const focus = (await client.getProject(id)).focus;
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: focus.activationVersion, text: 'Vorrei qualcosa di più leggero, per favore.' });
    const turns = await eventually(async () => (await database.pool.query<{ status: string }>('SELECT status FROM tutor_turns WHERE project_id=$1', [id])).rows, (rows) => rows.length > 0 && rows.every(({ status }) => status !== 'accepted' && status !== 'running'), 'The Tutor turn did not end.');

    // The Tutor was told why and chose again inside the same turn: nothing failed, nothing was administered, the held continuation is the direct one.
    expect(turns).toEqual([{ status: 'completed' }]);
    expect(tutorInputs.length).toBeGreaterThanOrEqual(2);
    expect(tutorInputs.at(-1)).toMatch(/in preparazione/i);
    const entries = await database.pool.query<{ action: string }>("SELECT action FROM tutor_entries WHERE project_id=$1 AND author='tutor' ORDER BY seq", [id]);
    expect(entries.rows.map(({ action }) => action)).toEqual(['ask']);
    const held = await database.pool.query<{ request: { learnerRequest?: unknown } }>("SELECT administration_request AS request FROM exercise_preparations WHERE project_id=$1 AND status='pending' AND level=2 AND administration_request IS NOT NULL", [id]);
    expect(held.rows).toHaveLength(1);
    expect(held.rows[0]!.request.learnerRequest).toBeUndefined();
    expect((await client.getProject(id)).exercises ?? []).toHaveLength(0);
  }, 300_000);
});
