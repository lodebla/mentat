// Acceptance tests written by the orchestrator BEFORE the implementation of I09.
// The implementer may change it, but every change is compared against the saved original and must be justified
// under «Modifiche ai test di acceptance» in decisions/I09.md. The behaviour asserted below must not change;
// fixtures, names and output shapes may be adapted (the orchestrator could not run this file).
// Harness copied from tests/I03-acceptance.test.ts. The controlled provider returns no usage and the models are local
// and unpriced, so every call has no known cost. Unknown at writing time, to be adapted: the cost read (here
// `GET /api/projects/:id/costs`) and its shape (here `sessions[]` with sessionId, knownTotal, callsWithoutKnownCost and
// `roles[]` with role, calls and `byProvenance` counts).
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type RoleCost = { role: string; calls: number; byProvenance: Record<string, number>; knownTotal: number | null };
type Costs = { sessions: { sessionId: string; knownTotal: number | null; callsWithoutKnownCost: number; roles: RoleCost[] }[] };

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();
const tutorScript: object[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const poolItem = {
  itemId: 'e15-item', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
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

// A project with two independent nodes, a ready pool item on «joins», an active session on «joins» and one administered exercise.
async function administered(topic: string): Promise<{ id: string; sessionId: string; exerciseId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join e subquery', expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
  const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  const sessionId = activation.refs.sessionId!;
  tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
  await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
  const view = await eventually(() => client.getProject(id), (snapshot) => (snapshot.exercises?.length ?? 0) > 0, 'Exercise missing.');
  return { id, sessionId, exerciseId: view.exercises![0]!.exerciseId };
}

/** Every event of the public history: one page holds at most 100 (the original called `getProjectEventHistory(id, undefined, 500)`). */
async function allEvents(id: string) {
  const events = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(id, before, 100);
    events.push(...page.events);
    if (page.nextBefore === null) return events;
    before = page.nextBefore;
  }
}

describe('I09 acceptance: session costs keep reported amounts, estimates and calls without a known cost apart, never turning unknown into zero', () => {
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
          version: '1',
          concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [
            { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
            { id: 't2', conceptId: 'subquery', revision: '1', statement: 'Spiegare una subquery', requiredLevel: 2 },
          ],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery'] }],
        };
        else if (input.model === 'tutor') {
          const next = tutorScript.shift() ?? { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } } };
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i09@example.test', password: 'a-long-i09-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  function contest(id: string, body: object) {
    return authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/commands/contest_evaluation`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

  async function evaluatedPass(topic: string) {
    const administeredExercise = await administered(topic);
    const { id, exerciseId } = administeredExercise;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    const evaluated = await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    if (evaluated.phase !== 'evaluated') throw new Error('not evaluated');
    expect(evaluated.evidence.outcome).toBe('pass');
    return { ...administeredExercise, evidenceId: evaluated.evidence.evidenceId, itemId: evaluated.item!.itemId };
  }

  const costsUrl = (id: string) => `${environment.baseUrl}/api/projects/${id}/costs`;
  async function costsOf(id: string): Promise<Costs> {
    const response = await authenticatedFetch(costsUrl(id));
    expect(response.status).toBe(200);
    return await response.json() as Costs;
  }

  it('counts the session calls per role and provenance, and with no known cost shows «unknown», not zero', async () => {
    const { id, sessionId } = await evaluatedPass('Costi');
    const session = (await costsOf(id)).sessions.find((entry) => entry.sessionId === sessionId)!;
    const tutor = session.roles.find((entry) => entry.role === 'tutor')!;
    expect(tutor.calls).toBeGreaterThan(0);
    const calls = session.roles.reduce((sum, entry) => sum + entry.calls, 0);
    // Each call is counted under exactly one provenance.
    for (const role of session.roles) expect(Object.values(role.byProvenance).reduce((sum, count) => sum + count, 0)).toBe(role.calls);
    expect(session.callsWithoutKnownCost).toBe(calls);
    expect(session.knownTotal).toBeNull();
    expect(tutor.knownTotal).toBeNull();
  }, 400_000);

  it('is read only by the owner', async () => {
    const { id } = await evaluatedPass('Costi privati');
    expect((await costsOf(id)).sessions.length).toBeGreaterThan(0);
    const other = await client.createAccount({ email: 'i09-other@example.test', password: 'a-long-i09-other-password', birthYear: 1991 });
    const login = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: other.email, password: 'a-long-i09-other-password' }) });
    const foreign = { cookie: login.headers.get('set-cookie')?.split(';', 1)[0] ?? '' };
    expect([403, 404]).toContain((await fetch(costsUrl(id), { headers: foreign })).status);
  }, 400_000);
});

