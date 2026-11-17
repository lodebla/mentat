// Acceptance tests written by the orchestrator BEFORE the implementation of T07.
// They exercise only the public API (commands, project snapshot, events) with a controlled provider.
// The implementer may change them, but every change is compared against the saved original and must be justified.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
const ask: ScriptedCall = {
  name: 'ask',
  args: { conceptId: 'node-a', intent: 'Check understanding', presentation: { message: 'Che cosa succede se la replica è in ritardo?' }, response: { kind: 'free_text' } },
};

let environment: TestEnvironment;
let client: MentatClient;
let baseUrl = '';
let cookie = '';
// One entry per provider invocation; an empty array means "the model answered without calling any tool".
const scripts: ScriptedCall[][] = [];
const requests: string[] = [];
// ASSUMPTION to adapt (and log) if the contract differs: the stop command is `client.stopTutor(projectId,
// { commandId, sessionId, turnId, expectedActivationVersion })` and the message receipt carries `refs.turnId`.
let held: PromiseWithResolvers<void> | undefined;
let arrived = Promise.withResolvers<void>();
function holdNextInvocation(): { arrived: Promise<void>; release: () => void } {
  const gate = Promise.withResolvers<void>();
  held = gate;
  return { arrived: arrived.promise, release: () => gate.resolve() };
}
// One entry per provider invocation, consumed before `scripts`: an HTTP status to fail with, or 'ok'.
const faults: (number | 'ok')[] = [];

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', async () => {
    requests.push(body);
    // When armed, the provider keeps the invocation open until the test releases it.
    if (held) { const gate = held; held = undefined; arrived.resolve(); arrived = Promise.withResolvers<void>(); await gate.promise; }
    const fault = faults.shift() ?? 'ok';
    if (fault !== 'ok') {
      response.writeHead(fault, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: fault === 401 ? 'Invalid credentials' : 'Provider temporarily unavailable' } }));
      return;
    }
    const script = scripts.shift() ?? [ask];
    const calls = script.map((call, index) => ({ index, id: `call-${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }));
    const delta = calls.length > 0 ? { tool_calls: calls } : { content: 'Rispondo senza usare strumenti.' };
    const finish = calls.length > 0 ? 'tool_calls' : 'stop';
    const chunk = (payload: object) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', ...payload })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ choices: [{ index: 0, delta, finish_reason: null }] }));
    response.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } }));
    response.end('data: [DONE]\n\n');
  });
});

async function waitForEvent(projectId: string, after: number, name: string): Promise<void> {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`, { headers: { cookie }, signal: controller.signal });
  if (!response.ok || !response.body) throw new Error(`Could not open event stream: ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  try {
    while (!transcript.includes(`event: ${name}`)) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`Event stream closed before ${name}: ${transcript}`);
      transcript += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
}

async function startStudy(topic: string): Promise<{ projectId: string; sessionId: string }> {
  const creation = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Understand replicas', expectedCapabilities: 'Reason about lag' } });
  await waitForEvent(creation.projectId, creation.seq, 'project_created');
  const activation = await client.activateSession(creation.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId: creation.projectId, sessionId: activation.refs.sessionId! };
}

async function say(projectId: string, sessionId: string, text: string): Promise<void> {
  const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
  await waitForEvent(projectId, receipt.seq, 'conversation_updated');
}

describe('T07 acceptance: stopping a turn and writing while the Tutor answers', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    baseUrl = environment.baseUrl ?? '';
    const code = await createBootstrapCode(environment);
    const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, email: 't07@example.test', password: 'a-t07-acceptance-password', birthYear: 1990 }) });
    expect(bootstrap.status).toBe(201);
    cookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    client = new MentatClient({ baseUrl, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing endpoint credential.');
    await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    const disclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'tutor');
    if (!disclosure) throw new Error('Missing tutor disclosure.');
    await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
  }, 60_000);

  it('stops an open turn once: the late answer adds nothing and repeating the stop changes nothing', async () => {
    const { projectId, sessionId } = await startStudy('Stop');
    const invocation = holdNextInvocation();
    const sent = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Spiegami il ritardo di replica' });
    await invocation.arrived;

    const command = { commandId: newCommandId(), sessionId, turnId: sent.refs.turnId!, expectedActivationVersion: 1 };
    const receipt = await client.stopTutor(projectId, command);
    expect(await client.stopTutor(projectId, command)).toEqual(receipt);
    await waitForEvent(projectId, sent.seq, 'conversation_updated');

    // The provider answers after the stop: the first commit won, nothing may be appended.
    invocation.release();
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const conversation = (await client.getProject(projectId)).conversation;
    const entries = conversation?.entries ?? [];
    expect(entries.filter((entry) => entry.author === 'learner').map((entry) => entry.text)).toEqual(['Spiegami il ritardo di replica']);
    expect(entries.filter((entry) => entry.author === 'tutor' && entry.action !== undefined)).toEqual([]);
    // The learner is told the answer was interrupted by their own choice, not by a failure.
    const visible = JSON.stringify(conversation);
    expect(visible).toContain('fermata da te');
    expect(visible).not.toContain('Il Tutor non è riuscito a rispondere');

    // Stopping a turn that has already ended reports it and has no other effect.
    const late = await client.stopTutor(projectId, { ...command, commandId: newCommandId() });
    expect(JSON.stringify(late)).toMatch(/gi[aà] conclus|already/i);
    expect((await client.getProject(projectId)).conversation?.entries).toEqual(entries);
  }, 120_000);

  it('queues a message written during the turn and delivers it in order as the next turn', async () => {
    const { projectId, sessionId } = await startStudy('Queue');
    const firstRequest = requests.length;
    const invocation = holdNextInvocation();
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Prima domanda' });
    await invocation.arrived;

    // Written while the Tutor is answering: accepted at once and visibly waiting.
    const queued = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Aggiungo un dettaglio' });
    expect(queued.status).toBe('completed');
    const during = (await client.getProject(projectId)).conversation?.entries ?? [];
    expect(during.filter((entry) => entry.author === 'learner').map((entry) => entry.text)).toEqual(['Prima domanda', 'Aggiungo un dettaglio']);
    expect(JSON.stringify(during.find((entry) => entry.text === 'Aggiungo un dettaglio'))).toContain('queued');
    // Only one invocation so far: the queued message did not start a second turn in parallel.
    expect(requests.slice(firstRequest)).toHaveLength(1);

    scripts.push([ask], [{ name: 'explain', args: { conceptId: 'node-a', intent: 'Explain', presentation: { message: 'Ecco il dettaglio richiesto.' } } }]);
    invocation.release();
    const deadline = Date.now() + 60_000;
    let entries = during;
    while (Date.now() < deadline) {
      entries = (await client.getProject(projectId)).conversation?.entries ?? [];
      if (entries.filter((entry) => entry.author === 'tutor' && entry.action !== undefined).length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    // The first turn ended with its action, then the queued message started the next one by itself.
    expect(entries.filter((entry) => entry.author === 'tutor' && entry.action !== undefined).map((entry) => entry.action)).toEqual(['ask', 'explain']);
    expect(entries.filter((entry) => entry.author === 'learner').map((entry) => entry.text)).toEqual(['Prima domanda', 'Aggiungo un dettaglio']);
    expect(requests.slice(firstRequest)).toHaveLength(2);
    expect(requests[firstRequest + 1]).toContain('Aggiungo un dettaglio');
    expect(JSON.stringify(entries)).not.toContain('"queued"');
  }, 120_000);
});
