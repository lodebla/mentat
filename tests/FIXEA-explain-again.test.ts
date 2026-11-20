// FIXEA: «Spiegami di nuovo questo» queued behind an active turn is still an explanation-only turn, exempt from the ordinary
// explain limit, once the turn it waited for has answered. Public API, Postgres, web and worker; the provider answer is held.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, readExplainAgainIntent } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const performanceId = crypto.randomUUID();
const roadmap = {
  concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
  targets: [{ id: 'ta', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
};
const offer = { label: 'Spiegami di nuovo questo', targetId: 'ta', targetRevision: '1', level: 2 } as const;
interface Call { name: string; args: object }
const explain = (message: string): Call => ({ name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message } } });
const ask = (message: string): Call => ({ name: 'ask', args: { conceptId: 'joins', intent: 'Verificare', presentation: { message }, response: { kind: 'free_text' } } });

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
const tutorBodies: string[] = [];
const tutorScript: Call[] = [];
/** While set, the Tutor provider holds its answer: the turn stays active and the learner can queue a message behind it. */
let tutorGate: Promise<void> | null = null;
const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', async () => {
    const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[] };
    let call: Call;
    if (input.model === 'tutor') { tutorBodies.push(body); call = tutorScript.shift() ?? explain('Spiegazione di riserva.'); await tutorGate; }
    else if (input.model === 'roadmap') call = { name: 'propose_roadmap', args: { version: '1', ...roadmap, performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] } };
    else throw new Error(`Unexpected provider call for ${input.model}.`);
    const chunk = (payload: object) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, ...payload })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, finish_reason: null }] }));
    response.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }));
    response.end('data: [DONE]\n\n');
  });
});

async function conversation(projectId: string) {
  return (await client.getProject(projectId)).conversation!;
}

async function studying(topic: string): Promise<{ projectId: string; sessionId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(project.projectId)).roadmap?.status, { timeout: 30_000 }).toBe('proposed');
  await client.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(project.projectId)).roadmap!.version });
  const activation = await client.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  return { projectId: project.projectId, sessionId: activation.refs.sessionId! };
}

async function say(projectId: string, sessionId: string, text: string, call: Call): Promise<void> {
  tutorScript.push(call);
  const before = (await conversation(projectId)).entries.length;
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
  await expect.poll(async () => (await conversation(projectId)).entries.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(before + 2);
  await expect.poll(async () => (await conversation(projectId)).status, { timeout: 30_000 }).not.toBe('responding');
}

describe('FIXEA «Spiegami di nuovo questo» queued behind an active turn', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    const bootstrap = await fetch(`${environment.baseUrl}/api/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: await createBootstrapCode(environment), email: 'fixea@example.test', password: 'a-fixea-explain-password', birthYear: 1990 }) });
    expect(bootstrap.status).toBe(201);
    cookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find((credential) => credential.kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['tutor', 'tutor']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
    provider.closeAllConnections();
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
  }, 60_000);

  /** Two ordinary explains, a third held, and «Spiegami di nuovo questo» queued behind it; the held answer is written after the request. */
  async function queuedBehindThirdExplain(topic: string) {
    const { projectId, sessionId } = await studying(topic);
    await say(projectId, sessionId, 'Uno', explain('Prima spiegazione ordinaria.'));
    await say(projectId, sessionId, 'Due', explain('Seconda spiegazione ordinaria.'));
    const release = Promise.withResolvers<void>();
    tutorGate = release.promise;
    const heldBefore = tutorBodies.length;
    // Explanation-only turn: an `ask` is refused and the Tutor corrects itself with an explain, which is not the fourth ordinary one.
    tutorScript.push(explain('Terza spiegazione ordinaria.'), ask('Una domanda?'), explain('Ecco di nuovo la spiegazione.'));
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Tre' });
    await expect.poll(() => tutorBodies.length, { timeout: 30_000 }).toBe(heldBefore + 1);
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: `${offer.label}: Spiegare una join`, explainAgain: offer });
    expect((await conversation(projectId)).entries.at(-1)).toMatchObject({ author: 'learner', delivery: 'queued' });
    return { projectId, sessionId, heldBefore, release: () => { tutorGate = null; release.resolve(); } };
  }

  it('answers a request queued during the third ordinary explain as an explanation-only turn, exempt from the limit', async () => {
    const { projectId, heldBefore, release } = await queuedBehindThirdExplain('Coda');
    release();
    await expect.poll(async () => (await conversation(projectId)).entries.filter((entry) => entry.author === 'tutor').length, { timeout: 30_000 }).toBe(4);
    await expect.poll(async () => (await conversation(projectId)).status, { timeout: 30_000 }).not.toBe('responding');
    expect((await conversation(projectId)).entries.filter((entry) => entry.author === 'tutor').map((entry) => [entry.action, entry.text])).toEqual([
      ['explain', 'Prima spiegazione ordinaria.'], ['explain', 'Seconda spiegazione ordinaria.'], ['explain', 'Terza spiegazione ordinaria.'], ['explain', 'Ecco di nuovo la spiegazione.'],
    ]);
    expect(tutorBodies.length - heldBefore).toBe(3);
  }, 180_000);

  it('is the intent of no turn while it is queued, and of the turn that takes it over until that one answers', async () => {
    const { projectId, sessionId, release } = await queuedBehindThirdExplain('Intento');
    const database = createDatabase(environment.databaseUrl);
    try {
      // The turn it waits for is active: it is not that turn's intent.
      expect(await readExplainAgainIntent(database.pool, sessionId)).toBeNull();
      release();
      await expect.poll(async () => (await conversation(projectId)).entries.filter((entry) => entry.author === 'tutor').length, { timeout: 30_000 }).toBe(4);
      await expect.poll(async () => (await conversation(projectId)).status, { timeout: 30_000 }).not.toBe('responding');
      // Answered by the turn that took it over: the intent is spent.
      expect(await readExplainAgainIntent(database.pool, sessionId)).toBeNull();
    } finally { await database.pool.end(); }
  }, 180_000);
});
