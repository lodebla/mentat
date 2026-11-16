// Acceptance tests written by the orchestrator BEFORE the implementation of T03.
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
const explain = (message: string): ScriptedCall => ({
  name: 'explain',
  args: { conceptId: 'node-a', intent: 'Explain', presentation: { message } },
});

let environment: TestEnvironment;
let client: MentatClient;
let baseUrl = '';
let cookie = '';
// One entry per provider invocation; an empty array means "the model answered without calling any tool".
const scripts: ScriptedCall[][] = [];
const requests: string[] = [];

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    requests.push(body);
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

describe('T03 acceptance: one admitted teaching action per turn', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    baseUrl = environment.baseUrl ?? '';
    const code = await createBootstrapCode(environment);
    const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, email: 't03@example.test', password: 'a-t03-acceptance-password', birthYear: 1990 }) });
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

  it('gives up after the correction budget with a retry offer and no invented or partial action', async () => {
    const { projectId, sessionId } = await startStudy('Rejected turns');
    const firstRequest = requests.length;
    // Three rejected responses exhaust the configured budget.
    scripts.push([], [ask, explain('Non deve comparire.')], [{ name: 'ask', args: { conceptId: 'node-a' } }]);
    await say(projectId, sessionId, 'Spiegami il ritardo di replica');

    const snapshot = await client.getProject(projectId);
    const entries = snapshot.conversation?.entries ?? [];
    // The learner message is kept; no teaching action was confirmed.
    expect(entries.filter((entry) => entry.author === 'learner').map((entry) => entry.text)).toEqual(['Spiegami il ritardo di replica']);
    expect(entries.filter((entry) => entry.author === 'tutor' && entry.action !== undefined)).toEqual([]);
    const visible = JSON.stringify(snapshot.conversation);
    expect(visible).toContain('Il Tutor non è riuscito a rispondere');
    expect(visible).not.toContain('Non deve comparire.');
    // The budget is finite: the initial answer plus at most three corrections.
    const invocations = requests.slice(firstRequest);
    expect(invocations.length).toBeGreaterThanOrEqual(3);
    expect(invocations.length).toBeLessThanOrEqual(4);
    // Each correction tells the model why the previous answer was rejected.
    expect(invocations[1]).not.toEqual(invocations[0]);

    // «Riprova»: the same learner message can be answered afterwards without sending it twice.
    scripts.push([ask]);
    const retry = await client.retryTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await waitForEvent(projectId, retry.seq, 'conversation_updated');
    const after = (await client.getProject(projectId)).conversation?.entries ?? [];
    expect(after.at(-1)).toEqual(expect.objectContaining({ author: 'tutor', action: 'ask', text: 'Che cosa succede se la replica è in ritardo?' }));
  }, 120_000);

  it('blocks a fourth consecutive explanation, whatever the learner writes in between, and accepts the ask that follows', async () => {
    const { projectId, sessionId } = await startStudy('Explanation streak');
    scripts.push([explain('Prima spiegazione.')], [explain('Seconda spiegazione.')], [explain('Terza spiegazione.')]);
    await say(projectId, sessionId, 'Uno');
    await say(projectId, sessionId, 'Due');
    await say(projectId, sessionId, 'Tre');

    const firstRequest = requests.length;
    // The model insists on explaining; the code must reject it and accept the corrected ask.
    scripts.push([explain('Quarta spiegazione vietata.')], [ask]);
    await say(projectId, sessionId, 'Quattro');

    const entries = (await client.getProject(projectId)).conversation?.entries ?? [];
    const tutor = entries.filter((entry) => entry.author === 'tutor' && entry.action !== undefined).map((entry) => [entry.action, entry.text]);
    expect(tutor).toEqual([
      ['explain', 'Prima spiegazione.'],
      ['explain', 'Seconda spiegazione.'],
      ['explain', 'Terza spiegazione.'],
      ['ask', 'Che cosa succede se la replica è in ritardo?'],
    ]);
    expect(JSON.stringify(entries)).not.toContain('Quarta spiegazione vietata.');
    expect(requests.slice(firstRequest)).toHaveLength(2);

    // The ask reset the streak: an explanation is admitted again.
    scripts.push([explain('Spiegazione dopo la domanda.')]);
    await say(projectId, sessionId, 'Cinque');
    const last = ((await client.getProject(projectId)).conversation?.entries ?? []).at(-1);
    expect(last).toEqual(expect.objectContaining({ author: 'tutor', action: 'explain', text: 'Spiegazione dopo la domanda.' }));
  }, 120_000);
});
