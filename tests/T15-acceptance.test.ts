// Acceptance tests written by the orchestrator BEFORE the implementation of T15.
// The implementer may change it, but every change is compared against the saved original and must be justified
// under «Modifiche ai test di acceptance» in decisions/T15.md. The behaviour asserted below must not change;
// fixtures, names and output shapes may be adapted (the orchestrator could not run this file).
// Unknown at writing time, to be adapted: the command and SDK method for ↻ (here `rephraseTutorEntry` with
// `entryId` and `choice` among `shorter | example | diagram | detailed`), the entry fields that link the learner
// choice and the new explanation to the original (here `rephraseOf` and `choice`), and how the recent choices
// reach the Tutor (here: the counts appear in the next Tutor request).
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
const performanceId = crypto.randomUUID();
const tutorScript: object[] = [];
const tutorRequests: string[] = [];
const ORIGINAL = 'La LEFT JOIN conserva tutte le righe della tabella di sinistra, anche senza corrispondenza.';

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const poolItem = {
  itemId: 't15-item', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
};
const explain = (message: string) => ({ name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message } } });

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

async function studying(topic: string): Promise<{ id: string; sessionId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
  const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  return { id, sessionId: activation.refs.sessionId! };
}

// The ↻ command; the SDK method does not exist yet.
type RephraseClient = MentatClient & { rephraseTutorEntry(projectId: string, input: { commandId: string; sessionId: string; expectedActivationVersion: number; entryId: string; choice: 'shorter' | 'example' | 'diagram' | 'detailed' }): Promise<unknown> };

describe('T15 acceptance: «Riformula» adds a linked explanation without replacing the original and orients later turns', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        let name = input.tools[0]!.function.name;
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; draft?: object } : {};
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        };
        else if (input.model === 'tutor') {
          tutorRequests.push(body);
          const next = tutorScript.shift() ?? explain('Spiegazione di riserva.');
          name = (next as { name: string }).name;
          output = (next as { args: object }).args;
        }
        else if (name === 'submit_exercise_draft') output = { item: { ...poolItem, itemId: preparation.itemId } };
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
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 't15@example.test', password: 'a-long-t15-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('a rephrase is a linked learner choice, arrives at the end, leaves the original intact, does not consume the explain limit and is counted for later turns', async () => {
    const { id, sessionId } = await studying('Riformula');
    // Three ordinary explains in a row: the ordinary limit is reached.
    tutorScript.push(explain(ORIGINAL));
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => JSON.stringify((await client.getProject(id)).conversation), { timeout: 30_000 }).toContain(ORIGINAL);
    for (const text of ['Continua', 'Ancora']) {
      tutorScript.push(explain(`Spiegazione ordinaria: ${text}.`));
      await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
      await expect.poll(async () => JSON.stringify((await client.getProject(id)).conversation), { timeout: 30_000 }).toContain(`Spiegazione ordinaria: ${text}.`);
    }
    const before = (await client.getProject(id)).conversation!;
    const original = before.entries.find((entry) => entry.text === ORIGINAL)!;

    // ↻ «più breve» on the original: an explain is still accepted although three ordinary explains came before.
    tutorScript.push(explain('Versione breve: la LEFT JOIN tiene la sinistra.'));
    await (client as RephraseClient).rephraseTutorEntry(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, entryId: original.entryId, choice: 'shorter' });
    const after = await eventually(() => client.getProject(id), (view) => JSON.stringify(view.conversation).includes('Versione breve'), 'Rephrase missing.');
    const entries = after.conversation!.entries;
    // The original is unchanged; the learner choice and the new explanation are appended at the end, linked to it.
    expect(entries.find((entry) => entry.entryId === original.entryId)).toEqual(original);
    const choice = entries.at(-2)!;
    const rephrased = entries.at(-1)!;
    expect(choice).toMatchObject({ author: 'learner', rephraseOf: original.entryId, choice: 'shorter' });
    expect(rephrased).toMatchObject({ author: 'tutor', action: 'explain', rephraseOf: original.entryId });
    expect(rephrased.text).toContain('Versione breve');

    // The recent choices orient the next ordinary turn.
    const tutorBefore = tutorRequests.length;
    tutorScript.push({ name: 'ask', args: { conceptId: 'joins', intent: 'Verificare', presentation: { message: 'Proviamo?' }, response: { kind: 'free_text' } } });
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Ok' });
    await expect.poll(() => tutorRequests.length, { timeout: 30_000 }).toBeGreaterThan(tutorBefore);
    expect(tutorRequests.slice(tutorBefore).join('\n')).toMatch(/shorter|più breve/);
  }, 400_000);

  it('during an exercise ↻ is not a help path: the command is refused and nothing is appended', async () => {
    const { id, sessionId } = await studying('Riformula durante la prova');
    tutorScript.push(explain(ORIGINAL));
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => JSON.stringify((await client.getProject(id)).conversation), { timeout: 30_000 }).toContain(ORIGINAL);
    const original = (await client.getProject(id)).conversation!.entries.find((entry) => entry.text === ORIGINAL)!;
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Mettimi alla prova' });
    await eventually(() => client.getProject(id), (view) => (view.exercises ?? []).some((exercise) => exercise.phase === 'awaiting_answer'), 'Exercise missing.');
    const count = (await client.getProject(id)).conversation!.entries.length;
    const tutorBefore = tutorRequests.length;
    await expect((client as RephraseClient).rephraseTutorEntry(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, entryId: original.entryId, choice: 'example' })).rejects.toMatchObject({ status: 409 });
    expect((await client.getProject(id)).conversation!.entries).toHaveLength(count);
    expect(tutorRequests.length).toBe(tutorBefore);
  }, 400_000);
});
