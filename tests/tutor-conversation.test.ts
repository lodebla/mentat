import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let client: MentatClient;
let baseUrl = '';
let cookie = '';
const provider = createServer((_request, response) => {
  const args = { conceptId: 'node-a', intent: 'Explore the scenario', presentation: { message: 'Che cosa proveresti per primo?' }, response: { kind: 'choice', options: ['A', 'B'] } };
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'ask', arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
  response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"local-test-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":40,"completion_tokens":9,"total_tokens":49}}\n\n');
  response.end('data: [DONE]\n\n');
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
      if (transcript.includes('event: resync')) throw new Error(`Event stream requested resync: ${transcript}`);
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
}

describe('persistent tutor conversation', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    baseUrl = environment.baseUrl ?? '';
    const code = await createBootstrapCode(environment);
    const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, email: 'tutor@example.test', password: 'a-tutor-test-password', birthYear: 1990 }) });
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

  it('persists the original learner message and one tutor action, including after a repeated command', async () => {
    const creation = await client.createProject({ commandId: newCommandId(), topic: 'Replicas', goal: { expectedKnowledge: 'Understand replicas', expectedCapabilities: 'Reason about lag' } });
    await waitForEvent(creation.projectId, creation.seq, 'project_created');
    const activation = await client.activateSession(creation.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
    const command = { commandId: newCommandId(), sessionId: activation.refs.sessionId, expectedActivationVersion: 1, text: 'Prima riga\nSeconda riga — perché?' };
    const post = () => fetch(`${baseUrl}/api/projects/${creation.projectId}/commands/send_tutor_message`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(command) });
    const first = await post();
    expect(first.status).toBe(202);
    const receipt = await first.json();
    const duplicate = await post();
    expect(duplicate.status).toBe(202);
    expect(await duplicate.json()).toEqual(receipt);
    await waitForEvent(creation.projectId, receipt.seq, 'conversation_updated');
    const snapshot = await (await fetch(`${baseUrl}/api/projects/${creation.projectId}`, { headers: { cookie } })).json() as { conversation?: { entries: { author: string; text: string; action?: string }[] } };
    expect(snapshot.conversation?.entries).toEqual([
      expect.objectContaining({ author: 'learner', text: command.text }),
      expect.objectContaining({ author: 'tutor', text: 'Che cosa proveresti per primo?', action: 'ask' }),
    ]);
  }, 60_000);
});
