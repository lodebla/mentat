// Acceptance test written by the orchestrator BEFORE the implementation of T17.
// Public API only (commands, project snapshot, event history); the controlled provider is the model boundary.
// The implementer may change it, but every change is compared against the saved original and must be justified
// under «Modifiche ai test di acceptance» in decisions/T17.md. The behaviour asserted below must not change.
// Assumptions to adapt (and log): the tools are named `list_sessions`, `search_history` and `read_history` as in the ticket;
// a cross-project search is asked with `scope: 'all'` and `read_history` takes `{ sessionId }`. Harness from G14.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
const ask: ScriptedCall = {
  name: 'ask',
  args: { conceptId: 'node-a', intent: 'Check understanding', presentation: { message: 'Cosa ricordi?' }, response: { kind: 'free_text' } },
};
const MEMORY_MARKER = 'ricordoCondiviso_41b7';
// The part of the marker a search can use: the provider request repeats a call's arguments, so a query with the whole marker would put it in the
// request the exclusion check inspects (adaptation logged in decisions/T17.md).
const MEMORY_WORD = 'ricordoCondiviso';

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
const scripts: ScriptedCall[][] = [];
const requests: string[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    requests.push(body);
    const calls = (scripts.shift() ?? [ask]).map((call, index) => ({ index, id: `call-${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }));
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } } : {}) })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: calls }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

describe('T17 acceptance: the Tutor finds authorized history across projects, never excluded projects, and reading changes nothing', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 't17@example.test', password: 'a-long-t17-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing endpoint credential.');
    await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
  }, 60_000);

  async function study(topic: string): Promise<{ projectId: string; sessionId: string }> {
    const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Storico', expectedCapabilities: 'Ricordare' } });
    await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
    const activation = await client.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
    return { projectId: project.projectId, sessionId: activation.refs.sessionId! };
  }

  async function say(projectId: string, sessionId: string, text: string, turn: ScriptedCall[][]): Promise<string[]> {
    const first = requests.length;
    scripts.push(...turn);
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
    await expect.poll(() => requests.length - first, { timeout: 60_000 }).toBe(turn.length);
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries?.filter((entry) => entry.author === 'tutor').length ?? 0, { timeout: 30_000 }).toBeGreaterThan(0);
    return requests.slice(first);
  }

  it('a search from another project finds the authorized session, and stops reaching it once its project is excluded, by search or by ID', async () => {
    const source = await study('Progetto con il ricordo');
    await say(source.projectId, source.sessionId, `Lavoro con ${MEMORY_MARKER} ogni giorno`, [[ask]]);

    const other = await study('Altro progetto');
    const found = await say(other.projectId, other.sessionId, 'Ti ricordi cosa ti avevo detto?', [
      [{ name: 'list_sessions', args: { scope: 'all' } }],
      [{ name: 'search_history', args: { query: MEMORY_WORD, scope: 'all' } }],
      [{ name: 'read_history', args: { sessionId: source.sessionId } }],
      [ask],
    ]);
    // The tool results reach the model in the request that follows each call.
    expect(found[1]).toContain(source.sessionId);
    expect(found[2]).toContain(MEMORY_MARKER);
    expect(found[3]).toContain(MEMORY_MARKER);

    await client.setSearchExclusion(source.projectId, { commandId: newCommandId(), excludeFromOtherProjectsSearch: true });
    const refused = await say(other.projectId, other.sessionId, 'E adesso?', [
      [{ name: 'list_sessions', args: { scope: 'all' } }],
      [{ name: 'search_history', args: { query: MEMORY_WORD, scope: 'all' } }],
      [{ name: 'read_history', args: { sessionId: source.sessionId } }],
      [ask],
    ]);
    expect(refused.slice(1).join('\n')).not.toContain(MEMORY_MARKER);
    expect(refused[1]).not.toContain(source.sessionId);

    // The excluded project still reads its own history.
    const own = await say(source.projectId, source.sessionId, 'Cerca nel mio storico', [
      [{ name: 'search_history', args: { query: MEMORY_MARKER } }],
      [ask],
    ]);
    expect(own[1]).toContain(MEMORY_MARKER);
  }, 300_000);

  it('reading history changes no evidence, progress, mastery, memory or availability', async () => {
    const { projectId, sessionId } = await study('Letture senza effetti');
    await say(projectId, sessionId, `Appunto ${MEMORY_MARKER} da rileggere`, [[ask]]);
    const pedagogical = /evidence|progress|mastery|memory|availability|unlock|grant|milestone/;
    const before = await client.getProject(projectId);
    const eventsBefore = (await client.getProjectEventHistory(projectId)).events.filter((event) => pedagogical.test(event.type)).length;

    await say(projectId, sessionId, 'Rileggi tutto', [
      [{ name: 'list_sessions', args: {} }],
      [{ name: 'search_history', args: { query: MEMORY_MARKER } }],
      [{ name: 'read_history', args: { sessionId } }],
      [ask],
    ]);

    const after = await client.getProject(projectId);
    expect((await client.getProjectEventHistory(projectId)).events.filter((event) => pedagogical.test(event.type)).length).toBe(eventsBefore);
    expect(after.learning).toEqual(before.learning);
    expect(after.memory).toEqual(before.memory);
    expect(after.exercises).toEqual(before.exercises);
    expect(after.focus).toEqual(before.focus);
  }, 300_000);
});
