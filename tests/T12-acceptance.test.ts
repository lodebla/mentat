// Acceptance tests written by the orchestrator BEFORE the implementation of T12.
// The implementer may change it, but every change is compared against the saved original and must be justified
// under «Modifiche ai test di acceptance» in decisions/T12.md. The behaviour asserted below must not change;
// fixtures, names and output shapes may be adapted (the orchestrator could not run this file).
// Unknown at writing time, to be adapted: how the compaction threshold is configured (here a test-environment option),
// which role produces the summaries (here `continuity_summary`, model `summary`) and the shape of its output.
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
// Request bodies received by the controlled provider, per configured model.
const requests: Record<'roadmap' | 'generator' | 'solver' | 'reviewer' | 'tutor' | 'summary', string[]> = { roadmap: [], generator: [], solver: [], reviewer: [], tutor: [], summary: [] };
let summaryFailures = 0;
const SUMMARY_MARKER = 'RIASSUNTO-T12';
const PREFERENCE = 'Preferisco esempi di cucina';
const OLDEST = 'Prima domanda molto vecchia';

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const item = {
  itemId: 't12-item', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe di sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN' }, { id: 'o2', text: 'INNER JOIN' }], correctOptionIds: ['o1'],
  artifacts: [], estimatedDurationSeconds: 30, version: 1, status: 'draft',
};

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

async function approvedProject(topic: string) {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await eventually(() => client.getProject(project.projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(project.projectId), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  await client.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  return project.projectId;
}

// Sends one learner message and waits until the Tutor reply to it is in the conversation.
async function exchange(projectId: string, sessionId: string, text: string) {
  const before = (await client.getProject(projectId)).conversation?.entries?.length ?? 0;
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
  await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries?.length ?? 0, { timeout: 30_000 }).toBeGreaterThanOrEqual(before + 2);
}

describe('T12 acceptance: long conversations stay usable and generators get a chat summary, never the transcript', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[] };
        if (input.model in requests) requests[input.model as keyof typeof requests].push(body);
        if (input.model === 'summary' && summaryFailures > 0) {
          summaryFailures -= 1;
          response.writeHead(500, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'summary down' } }));
          return;
        }
        let name = input.tools[0]!.function.name;
        let output: unknown;
        if (input.model === 'roadmap') output = {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        };
        else if (input.model === 'generator') output = { item };
        else if (input.model === 'solver') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else if (input.model === 'reviewer') output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item };
        else if (input.model === 'summary') output = { summary: `${SUMMARY_MARKER}: interessi SQL, esempi di cucina, contesto di lavoro analista.` };
        // The Tutor may not explain more than a few times in a row: every third answer is a question the next message replies to.
        else if (requests.tutor.length % 3 === 0) { name = 'ask'; output = { conceptId: 'joins', intent: 'Rispondere', presentation: { message: `Domanda ${requests.tutor.length}?` }, response: { kind: 'free_text' } }; }
        else { name = 'explain'; output = { conceptId: 'joins', intent: 'Rispondere', presentation: { message: `Risposta ${requests.tutor.length}.` } }; }
        const calls = [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }];
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: calls }, finish_reason: null }] })}\n\n`);
        response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
        response.end('data: [DONE]\n\n');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Provider not listening');

    // A low compaction threshold so a handful of exchanges crosses it (adapt to the configuration T12 introduces).
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, compactionThresholdEntries: 6 });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 't12@example.test', password: 'a-long-t12-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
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

  it('compaction replaces old entries only in the Tutor context; the log, pending activity and the chat are untouched, also when the summary fails', async () => {
    const projectId = await approvedProject('Compaction');
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const sessionId = activation.refs.sessionId!;
    // The first summary attempt fails: no entry and no pending activity may be lost.
    summaryFailures = 1;
    await exchange(projectId, sessionId, OLDEST);
    for (let index = 1; index <= 7; index += 1) await exchange(projectId, sessionId, `Messaggio numero ${index}`);
    const entries = (await client.getProject(projectId)).conversation?.entries ?? [];
    const learnerTexts = JSON.stringify(entries);
    expect(learnerTexts).toContain(OLDEST);
    for (let index = 1; index <= 7; index += 1) expect(learnerTexts).toContain(`Messaggio numero ${index}`);
    // A summary was produced (outside the failed attempt) and replaced the oldest entries in the next Tutor context.
    await expect.poll(() => requests.summary.length, { timeout: 30_000 }).toBeGreaterThan(1);
    await exchange(projectId, sessionId, 'Ultimo messaggio dopo la compaction');
    const lastTutorInput = requests.tutor.at(-1)!;
    expect(lastTutorInput).toContain(SUMMARY_MARKER);
    expect(lastTutorInput).not.toContain(OLDEST);
    expect(lastTutorInput).toContain('Ultimo messaggio dopo la compaction');
    // The internal summary is never shown in the chat, nor in the public history.
    const after = await client.getProject(projectId);
    expect(JSON.stringify(after.conversation)).not.toContain(SUMMARY_MARKER);
    expect(JSON.stringify(after.conversation)).toContain(OLDEST);
    // The history is paged (at most 100 events per page): read all of it.
    const pages: unknown[] = [];
    for (let before: number | undefined; ;) {
      const page = await client.getProjectEventHistory(projectId, before, 100);
      pages.push(page.events);
      if (page.nextBefore === null) break;
      before = page.nextBefore;
    }
    expect(JSON.stringify(pages)).not.toContain(SUMMARY_MARKER);
  }, 400_000);

  it('generators receive the chat summary with preferences, not the transcript, and another project sees nothing of it', async () => {
    const projectId = await approvedProject('Preferenze');
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    await exchange(projectId, activation.refs.sessionId!, `${PREFERENCE}, lavoro come analista.`);
    const generatorBefore = requests.generator.length;
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await expect.poll(() => requests.generator.length, { timeout: 60_000 }).toBeGreaterThan(generatorBefore);
    const generatorInput = requests.generator.slice(generatorBefore).join('\n');
    expect(generatorInput).toContain(SUMMARY_MARKER);
    expect(generatorInput).not.toContain(PREFERENCE);
    // Generators have no tool to read the conversation history.
    for (const body of requests.generator.slice(generatorBefore)) {
      // The controlled provider's own request bodies: shape asserted by the OpenAI-compatible client.
      const sent: { tools: { function: { name: string } }[] } = JSON.parse(body);
      const tools = sent.tools.map((tool) => tool.function.name);
      expect(tools.some((tool) => /session|conversation|history|messag/i.test(tool))).toBe(false);
    }
    // A project without chat gets no summary of the other project's conversation. The first project may still be preparing exercises
    // in the background: the requests of the other project are those that carry its own work identifiers.
    const otherId = await approvedProject('Isolato');
    const otherBefore = requests.generator.length;
    await client.prepareExercise(otherId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    const otherWork = async () => (await client.getProject(otherId)).exercisePreparations ?? [];
    await expect.poll(async () => { const work = await otherWork(); return work.length > 0 && work.every((entry) => entry.status !== 'pending'); }, { timeout: 60_000 }).toBe(true);
    const workIds = (await otherWork()).map((entry) => entry.workId);
    const otherRequests = requests.generator.slice(otherBefore).filter((body) => workIds.some((workId) => body.includes(workId)));
    expect(otherRequests.length).toBeGreaterThan(0);
    const otherInput = otherRequests.join('\n');
    expect(otherInput).not.toContain(SUMMARY_MARKER);
    expect(otherInput).not.toContain('analista');
  }, 400_000);
});
