// Acceptance tests written by the orchestrator BEFORE the implementation of E13.
// The implementer may change it, but every change is compared against the saved original and must be justified
// under «Modifiche ai test di acceptance» in decisions/E13.md. The behaviour asserted below must not change;
// fixtures, names and output shapes may be adapted (the orchestrator could not run this file).
// Unknown at writing time, to be adapted: how the generator input names seen exercises, errors and misconceptions
// (here asserted only through the texts it must contain), how an attachment passage is cited by an item (here
// `codeRefs` on the attachment's logical path, as for repository citations in G12/G14), and the exercise read route.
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
let endpointCredentialId = '';
const performanceId = crypto.randomUUID();
const SUMMARY_MARKER = 'RIASSUNTO-E13';
const TRANSCRIPT_ONLY = 'frase_solo_nella_trascrizione_71c2';
const PASSAGE = 'Il carrello abbandonato si unisce agli ordini con LEFT JOIN';
const generatorRequests: string[] = [];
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
  itemId: 'e13-item', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }, { id: 'o3', text: 'CROSS JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
};
// What the generator returns next; the item id is always the one received with the request.
let nextDraft: (itemId: string) => object = (itemId) => ({ ...poolItem, itemId });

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

async function approvedProject(topic: string): Promise<string> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
  return id;
}

async function prepared(projectId: string): Promise<{ status: string; failure?: string }> {
  const preparation = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
  const settled = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations?.find((entry) => entry.workId === preparation.workId)?.status !== 'pending', 'Preparation did not settle.');
  return settled.exercisePreparations!.find((entry) => entry.workId === preparation.workId)! as { status: string; failure?: string };
}

describe('E13 acceptance: contextual generation is private, self-contained and fed only with verified context', () => {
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
        else if (input.model === 'summary') output = { summary: `${SUMMARY_MARKER}: lavora in un ristorante, preferisce esempi di cucina.` };
        else if (input.model === 'tutor') {
          const next = tutorScript.shift() ?? { name: 'ask', args: { conceptId: 'joins', intent: 'Capire il contesto', presentation: { message: 'Dove usi le join?' }, response: { kind: 'free_text' } } };
          name = (next as { name: string }).name;
          output = (next as { args: object }).args;
        }
        else if (name === 'submit_exercise_draft') { generatorRequests.push(body); output = { item: nextDraft(preparation.itemId!) }; }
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e13@example.test', password: 'a-long-e13-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('the generator gets seen exercises, the error, the chat summary and verified attachment passages — never the transcript nor a history tool — and invalid references are refused', async () => {
    const projectId = await approvedProject('Contesto personale');
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const sessionId = activation.refs.sessionId!;
    const before = (await client.getProject(projectId)).conversation?.entries.length ?? 0;
    await client.sendTutorMessage(projectId, {
      commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: `Lavoro in un ristorante, ${TRANSCRIPT_ONLY}`,
      attachments: [{ name: 'ricette.md', contentBase64: Buffer.from(`# Ricette\n${PASSAGE}\nAltro testo non pertinente\n`).toString('base64') }],
    });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.length ?? 0, { timeout: 30_000 }).toBeGreaterThanOrEqual(before + 2);
    const logicalPath = (await client.getProject(projectId)).attachments![0]!.logicalPath;

    // A seen exercise answered wrongly: the error is the learner's, the generator must know it.
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Proponimi una prova.' });
    const administered = await eventually(() => client.getProject(projectId), (view) => (view.exercises?.length ?? 0) > 0, 'Exercise missing.');
    const exercise = administered.exercises![0]!;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o2'] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(projectId, exercise.exerciseId), (view) => view.phase === 'evaluated', 'Outcome missing.');

    // A contextual item citing the pertinent attachment passage with a verified reference is admitted.
    nextDraft = (itemId) => ({ ...poolItem, itemId, prompt: `Nel ristorante: ${PASSAGE}. Quale join usi?`, codeRefs: [{ path: logicalPath, startLine: 2, endLine: 2 }] });
    const generatorBefore = generatorRequests.length;
    expect(await prepared(projectId)).toMatchObject({ status: 'admitted' });
    const sent = generatorRequests.slice(generatorBefore).join('\n');
    expect(sent).toContain(poolItem.prompt);
    expect(sent).toContain('INNER JOIN');
    expect(sent).toContain(SUMMARY_MARKER);
    expect(sent).toContain(PASSAGE);
    expect(sent).not.toContain(TRANSCRIPT_ONLY);
    for (const body of generatorRequests.slice(generatorBefore)) {
      // The controlled provider's own request bodies: shape asserted by the OpenAI-compatible client.
      const request: { tools: { function: { name: string } }[] } = JSON.parse(body);
      expect(request.tools.some((tool) => /session|conversation|history|messag/i.test(tool.function.name))).toBe(false);
    }

    // A reference to a passage that does not exist in an active source is refused: the item is not admitted.
    nextDraft = (itemId) => ({ ...poolItem, itemId, prompt: 'Nel ristorante inventato: quale join usi?', codeRefs: [{ path: 'allegati/inesistente.md', startLine: 1, endLine: 1 }] });
    expect((await prepared(projectId)).status).not.toBe('admitted');
    nextDraft = (itemId) => ({ ...poolItem, itemId });
  }, 400_000);

  it('a personal item stays the learner’s: another account cannot read the item, the answer or the outcome', async () => {
    const projectId = await approvedProject('Privato');
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    nextDraft = (itemId) => ({ ...poolItem, itemId, prompt: 'Nel tuo ristorante: quale join conserva gli ordini senza cliente?' });
    expect(await prepared(projectId)).toMatchObject({ status: 'admitted' });
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.startTutor(projectId, { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: 1 });
    const administered = await eventually(() => client.getProject(projectId), (view) => (view.exercises?.length ?? 0) > 0, 'Exercise missing.');
    const exercise = administered.exercises![0]!;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(projectId, exercise.exerciseId), (view) => view.phase === 'evaluated', 'Outcome missing.');

    const other = await client.createAccount({ email: 'e13-other@example.test', password: 'a-long-e13-other-password', birthYear: 1995 });
    const login = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: other.email, password: 'a-long-e13-other-password' }) });
    expect(login.status).toBe(200);
    const otherCookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    for (const route of [`/api/projects/${projectId}`, `/api/projects/${projectId}/exercises/${exercise.exerciseId}`, `/api/projects/${projectId}/events/history`]) {
      const response = await fetch(`${environment.baseUrl}${route}`, { headers: { cookie: otherCookie } });
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain('Nel tuo ristorante');
    }
    // The administrator (bootstrap account) is not the owner of the other account's data either: an item of this
    // learner never enters another account's pool.
    const otherClient = new MentatClient({ baseUrl: environment.baseUrl!, fetch: (input, init = {}) => { const headers = new Headers(init.headers); headers.set('cookie', otherCookie); return fetch(input, { ...init, headers }); } });
    for (const disclosure of await otherClient.getProviderDisclosures()) await otherClient.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    const otherProject = await otherClient.createProject({ commandId: newCommandId(), topic: 'Altro learner', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    await eventually(() => otherClient.getProject(otherProject.projectId), (snapshot) => snapshot.status === 'ready', 'Other project was not created.');
    expect(JSON.stringify(await otherClient.getProject(otherProject.projectId))).not.toContain('Nel tuo ristorante');
  }, 400_000);
});
