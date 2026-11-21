// FIXE16: a contested attempt supports no new access. Public API with a controlled provider (harness from R11-acceptance).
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
let generated = 0;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const itemFor = (targetId: string, level: number, sequence: number) => level === 1
  ? { itemId: `fixe16-${targetId}-l1-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
      level: 1, type: 'multiple_choice', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
      options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
      estimatedDurationSeconds: 45, version: 1, status: 'draft' }
  : { itemId: `fixe16-${targetId}-l2-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
      level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
      ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
      estimatedDurationSeconds: 45, version: 1, status: 'draft' };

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

describe('FIXE16: contested attempts and new accesses', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { type: string; text?: string }[] }[] };
        const name = input.model === 'tutor' ? 'explain' : input.tools[0]!.function.name;
        const content = input.messages.findLast((message) => message.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; targetRevision?: string; level?: number; difficultyBand?: string; draft?: object } : {};
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [
            { id: 'basics', title: 'Basi delle join', estimatedMinutes: 30, prerequisiteIds: [] },
            { id: 'outer', title: 'Join esterne', estimatedMinutes: 30, prerequisiteIds: ['basics'] },
          ],
          targets: [
            { id: 'p1', conceptId: 'basics', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
            { id: 'p2', conceptId: 'basics', revision: '1', statement: 'Scegliere le colonne di unione', requiredLevel: 2 },
            { id: 'p3', conceptId: 'basics', revision: '1', statement: 'Leggere il risultato di una join', requiredLevel: 2 },
            { id: 'o1', conceptId: 'outer', revision: '1', statement: 'Usare una LEFT JOIN', requiredLevel: 2 },
          ],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['basics', 'outer'] }],
        };
        else if (name === 'submit_exercise_draft') {
          const targetId = preparation.targetId ?? 'p1';
          output = { item: { ...itemFor(targetId, preparation.level ?? 2, ++generated), targetRevision: preparation.targetRevision ?? '1', ...(preparation.difficultyBand ? { difficultyBand: preparation.difficultyBand } : {}) } };
        }
        else if (name === 'explain') output = { conceptId: 'basics', intent: 'Continuare', presentation: { message: 'Continuiamo.' } };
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixe16@example.test', password: 'a-long-fixe16-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  async function check(projectId: string, sessionId: string, targetId: string, right: boolean): Promise<string> {
    const known = new Set(((await client.getProject(projectId)).exercises ?? []).map(({ exerciseId }) => exerciseId));
    await client.administerExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
    const shown = await eventually(() => client.getProject(projectId), (snapshot) => (snapshot.exercises ?? []).some((entry) => !known.has(entry.exerciseId) && entry.sessionId === sessionId), 'The check was not administered.', 60_000);
    const exerciseId = shown.exercises!.find((entry) => !known.has(entry.exerciseId) && entry.sessionId === sessionId)!.exerciseId;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: right ? 'LEFT JOIN' : 'INNER JOIN' }] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: right ? 'easy' : 'effortful' });
    await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'The check was not evaluated.');
    return exerciseId;
  }

  it('a contested attempt does not complete the prerequisite for a recommendation or a new access; an active attempt does, and the history stays', async () => {
    const project = await client.createProject({ commandId: newCommandId(), topic: 'Tentativo contestato', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    const projectId = project.projectId;
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'skip' });

    const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'basics' })).refs.sessionId!;
    await check(projectId, sessionId, 'p1', true);
    const contestedId = await check(projectId, sessionId, 'p2', false);
    const contested = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/contest_evaluation`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), exerciseId: contestedId, reason: 'Domanda ambigua' }) });
    expect(contested.status).toBeLessThan(300);
    await eventually(() => client.getExercise(projectId, contestedId), (view) => JSON.stringify(view).includes('Contestato'), 'The contestation was not recorded.');
    await check(projectId, sessionId, 'p3', true);

    const blocked = await client.getProject(projectId);
    const outer = (snapshot: typeof blocked) => snapshot.focus.availability.find(({ conceptId }) => conceptId === 'outer')!;
    // p2 has no active attempt (its only answer is contested): no recommendation. TargetAttempted history is covered in the engine test.
    expect(outer(blocked).availability).toBe('locked');
    const refused = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: blocked.focus.activationVersion, nodeId: 'outer' }).then(() => null, (error: unknown) => error);
    expect(refused).not.toBeNull();
    const afterRefusal = await client.getProject(projectId);
    expect(afterRefusal.focus.access).toEqual(blocked.focus.access);

    // An active attempt on p2 completes the first pass: the recommendation and the access follow.
    await check(projectId, sessionId, 'p2', false);
    const opened = await eventually(() => client.getProject(projectId), (snapshot) => outer(snapshot).availability === 'available_relaxed', 'The active attempt did not complete the first pass.');
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: opened.focus.activationVersion, nodeId: 'outer' });
    expect(activation.refs.sessionId).toBeTruthy();
  }, 600_000);
});
