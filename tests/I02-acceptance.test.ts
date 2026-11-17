// Acceptance tests written by the orchestrator BEFORE the implementation of I02.
// Public API only (telemetry preferences, tutor commands, project snapshot) with a controlled provider and a
// controlled HTTP collector as the declared Diagnostics destination.
// The implementer may change them, but every change is compared against the saved original and must be justified.
//
// Assumption made without seeing the implementation: the destination is the one passed through
// `createTestEnvironment({ telemetryDestination })`, and batches leave within about ten seconds in tests.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const LEARNER_EMAIL = 'i02-learner@example.test';
const LEARNER_TEXT = 'Frase privata del learner 5b1e';
const TUTOR_TEXT = 'Domanda privata del Tutor 9c4d';

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
let collectorMode: 'ok' | 'hang' = 'ok';
const collected: string[] = [];

const provider = createServer((request, response) => {
  request.resume();
  request.on('end', () => {
    const args = JSON.stringify({ conceptId: 'node-a', intent: 'Check understanding', presentation: { message: TUTOR_TEXT }, response: { kind: 'free_text' } });
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } } : {}) })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-0', type: 'function', function: { name: 'ask', arguments: args } }] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

// The collector either accepts a batch or keeps the connection open without ever answering.
const collector = createServer((request, response) => {
  const parts: Buffer[] = [];
  request.on('data', (part: Buffer) => { parts.push(part); });
  request.on('end', () => {
    collected.push(Buffer.concat(parts).toString('latin1'));
    if (collectorMode === 'ok') { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{}'); }
  });
});

async function listen(server: typeof provider): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Server did not bind.');
  return address.port;
}

// Runs one complete tutor turn through the public API and returns how long the learner waited for the confirmed message.
async function tutorTurn(topic: string): Promise<number> {
  const creation = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Understand replicas', expectedCapabilities: 'Reason about lag' } });
  await expect.poll(async () => (await client.getProject(creation.projectId)).status, { timeout: 30_000 }).toBe('ready');
  const activation = await client.activateSession(creation.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  const started = Date.now();
  await client.sendTutorMessage(creation.projectId, { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: 1, text: LEARNER_TEXT });
  await expect.poll(async () => (await client.getProject(creation.projectId)).conversation?.entries.at(-1)?.text, { timeout: 30_000 }).toBe(TUTOR_TEXT);
  return Date.now() - started;
}

describe('I02 acceptance: Diagnostics telemetry never touches the learner turn', () => {
  beforeAll(async () => {
    const providerPort = await listen(provider);
    const collectorPort = await listen(collector);
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, telemetryDestination: `http://127.0.0.1:${collectorPort}` });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (cookie) headers.set('cookie', cookie);
      const response = await fetch(input, { ...init, headers });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
      return response;
    } });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: LEARNER_EMAIL, password: 'a-long-i02-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${providerPort}/v1\n`);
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
    for (const server of [provider, collector]) {
      if (!server.listening) continue;
      const closed = once(server, 'close');
      server.closeAllConnections();
      server.close();
      await closed;
    }
  }, 60_000);

  it('sends nothing before the choice is made, even with a destination configured', async () => {
    await tutorTurn('No choice yet');
    await delay(10_000);
    expect(collected).toEqual([]);
  }, 90_000);

  it('sends only technical data in the background once Diagnostics is chosen', async () => {
    await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: true, quality: false, content: false } });
    collectorMode = 'ok';
    await tutorTurn('Diagnostics on');
    await expect.poll(() => collected.length, { timeout: 30_000 }).toBeGreaterThan(0);
    await delay(3_000);
    const everything = collected.join('\n');
    // Never learner or tutor texts, never the account email.
    expect(everything).not.toContain(LEARNER_TEXT);
    expect(everything).not.toContain(TUTOR_TEXT);
    expect(everything).not.toContain(LEARNER_EMAIL);
    expect(everything).not.toContain('Diagnostics on');
  }, 90_000);

  it('completes the learner turn normally while the collector never answers', async () => {
    collectorMode = 'ok';
    const baseline = await tutorTurn('Collector healthy');
    collectorMode = 'hang';
    const duringOutage = [await tutorTurn('Collector stuck 1'), await tutorTurn('Collector stuck 2'), await tutorTurn('Collector stuck 3')];
    // Each turn confirmed its message (asserted inside tutorTurn) and none waited for the collector:
    // a stuck export would add the collector timeout, far beyond ordinary variation between turns.
    for (const elapsed of duringOutage) expect(elapsed).toBeLessThan(baseline + 5_000);
  }, 180_000);
});
