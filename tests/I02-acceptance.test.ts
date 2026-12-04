// I02: Diagnostics telemetry never touches the learner turn. Public API only (telemetry preferences, tutor commands, project snapshot and
// stream) with a controlled provider and a controlled HTTP collector as the declared Diagnostics destination, passed through
// `createTestEnvironment({ telemetryDestination })`; the exporter flushes every second once no turn is active.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const LEARNER_EMAIL = 'i02-learner@example.test';
const LEARNER_TEXT = 'Frase privata del learner 5b1e';
const TUTOR_TEXT = 'Domanda privata del Tutor 9c4d';
/** What the Tutor says to any other learner message. */
const answer = 'Risposta privata Ada example@example.test sk-private-secret';

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
/** The collector accepts a batch, keeps the connection open without ever answering, drops it, or answers 503. */
let mode: 'ok' | 'hang' | 'disconnect' | 'fail' = 'ok';
/** The prompt tokens the provider reports: a test sets a value of its own to find its records in the batches. */
let tokens = 40;
let releaseProvider: (() => void) | undefined;
let providerStarted: (() => void) | undefined;
let holdProvider = false;
const collected: string[] = [];

const provider = createServer((request, response) => {
  let body = '';
  request.on('data', (part: Buffer) => { body += part.toString('utf8'); });
  request.on('end', () => {
    const send = () => {
      const message = body.includes(LEARNER_TEXT) ? TUTOR_TEXT : answer;
      const args = JSON.stringify({ conceptId: 'node-a', intent: 'Check understanding', presentation: { message }, response: { kind: 'free_text' } });
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-0', type: 'function', function: { name: 'ask', arguments: args } }] }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: tokens, completion_tokens: 9, total_tokens: tokens + 9 } })}\n\n`);
      response.end('data: [DONE]\n\n');
    };
    if (holdProvider) { releaseProvider = send; providerStarted?.(); }
    else send();
  });
});

const collector = createServer((request, response) => {
  const parts: Buffer[] = [];
  request.on('data', (part: Buffer) => { parts.push(part); });
  request.on('end', () => {
    collected.push(Buffer.concat(parts).toString('latin1'));
    collector.emit('diagnostic-batch');
    if (mode === 'disconnect') request.socket.destroy();
    else if (mode !== 'hang') { response.writeHead(mode === 'fail' ? 503 : 200, { 'content-type': 'application/json' }); response.end('{}'); }
  });
});

async function listen(server: typeof provider): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Server did not bind.');
  return address.port;
}

async function choose(enabled: boolean) {
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: enabled, quality: false, content: false } });
}

// Runs one complete tutor turn through the public API and returns how long the learner waited for the confirmed message.
async function tutorTurn(topic: string): Promise<number> {
  const creation = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Understand replicas', expectedCapabilities: 'Reason about lag' } });
  await expect.poll(async () => (await client.getProject(creation.projectId)).status).toBe('ready');
  const activation = await client.activateSession(creation.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  const started = Date.now();
  await client.sendTutorMessage(creation.projectId, { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: 1, text: LEARNER_TEXT });
  await expect.poll(async () => (await client.getProject(creation.projectId)).conversation?.entries.at(-1)?.text).toBe(TUTOR_TEXT);
  return Date.now() - started;
}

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
  releaseProvider?.();
  await environment?.close();
  for (const server of [provider, collector]) {
    if (!server.listening) continue;
    const closed = once(server, 'close');
    server.closeAllConnections();
    server.close();
    await closed;
  }
}, 60_000);

// First in the file: the first test needs an instance where no telemetry choice was made yet.
describe('I02 acceptance: Diagnostics telemetry never touches the learner turn', () => {
  it('sends nothing before the choice is made, even with a destination configured', async () => {
    await tutorTurn('No choice yet');
    // Nothing must happen: three flush intervals of the exporter.
    await delay(3_000);
    expect(collected).toEqual([]);
  }, 90_000);

  it('sends only technical data in the background once Diagnostics is chosen', async () => {
    await choose(true);
    mode = 'ok';
    await tutorTurn('Diagnostics on');
    await expect.poll(() => collected.length).toBeGreaterThan(0);
    // Never learner or tutor texts, never the account email (the later batches are checked again at the end of the file).
    const everything = collected.join('\n');
    expect(everything).not.toContain(LEARNER_TEXT);
    expect(everything).not.toContain(TUTOR_TEXT);
    expect(everything).not.toContain(LEARNER_EMAIL);
    expect(everything).not.toContain('Diagnostics on');
  }, 90_000);

  it('completes the learner turn normally while the collector never answers', async () => {
    mode = 'ok';
    const baseline = await tutorTurn('Collector healthy');
    mode = 'hang';
    // The outage is real before the turns are measured: a batch reached the collector and is left without an answer.
    const hanging = once(collector, 'diagnostic-batch');
    const duringOutage = [await tutorTurn('Collector stuck 1')];
    await hanging;
    duringOutage.push(await tutorTurn('Collector stuck 2'), await tutorTurn('Collector stuck 3'));
    // Each turn confirmed its message (asserted inside tutorTurn) and none waited for the collector:
    // a stuck export would add the collector timeout, far beyond ordinary variation between turns.
    for (const elapsed of duringOutage) expect(elapsed).toBeLessThan(baseline + 5_000);
  }, 180_000);
});

describe('I02 public API isolation', () => {
  async function readFact(projectId: string, after: number, name: string) {
    const response = await fetch(`${environment.baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`, { headers: { cookie }, signal: AbortSignal.timeout(60_000) });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let transcript = '';
    try {
      while (!transcript.includes(`event: ${name}`)) {
        const part = await reader.read();
        if (part.done) throw new Error(`SSE closed before ${name}.`);
        transcript += decoder.decode(part.value, { stream: true });
      }
    } finally { await reader.cancel(); }
    return transcript;
  }
  async function project() {
    const created = await client.createProject({ commandId: newCommandId(), topic: 'Private name Ada', goal: { expectedKnowledge: 'Private goal', expectedCapabilities: 'Private text' } });
    await readFact(created.projectId, created.seq, 'project_created');
    const activation = await client.activateSession(created.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
    return { projectId: created.projectId, sessionId: activation.refs.sessionId! };
  }
  async function sendTurn(target: { projectId: string; sessionId: string }) {
    const previous = (await client.getProject(target.projectId)).conversation?.entries.length ?? 0;
    const receipt = await client.sendTutorMessage(target.projectId, { commandId: newCommandId(), sessionId: target.sessionId, expectedActivationVersion: 1, text: 'Learner private name Ada and sk-private-secret' });
    expect(receipt.status).toBe('completed');
    const transcript = await readFact(target.projectId, receipt.seq, 'conversation_updated');
    const snapshot = await client.getProject(target.projectId);
    expect(snapshot.conversation?.entries).toHaveLength(previous + 2);
    expect(snapshot.conversation?.entries.at(-1)?.text).toBe(answer);
    expect(transcript).toContain(answer);
  }

  it('does not begin a batch while the provider turn is active, then survives interrupted collection', async () => {
    await choose(true); mode = 'ok';
    const target = await project();
    holdProvider = true;
    const { promise: providerReached, resolve } = Promise.withResolvers<void>();
    providerStarted = resolve;
    const pending = sendTurn(target);
    await providerReached;
    const before = collected.length;
    // Nothing must happen while the turn is held: more than two flush intervals.
    await delay(2_500);
    expect(collected).toHaveLength(before);
    holdProvider = false; releaseProvider?.(); releaseProvider = undefined;
    await pending;
    mode = 'disconnect';
    await sendTurn(target);
    await expect.poll(() => collected.length).toBeGreaterThan(before);
    // Everything sent so far, the batches of the earlier tests included.
    const payload = collected.join('\n');
    for (const forbidden of ['Ada', LEARNER_EMAIL, 'sk-private-secret', 'Private goal', answer, target.projectId, target.sessionId, LEARNER_TEXT, TUTOR_TEXT, 'Diagnostics on']) expect(payload).not.toContain(forbidden);
  }, 120_000);

  it.each(['session', 'project'] as const)('does not retry copies after targeted %s erasure', async (kind) => {
    await choose(true); mode = 'fail';
    try {
      tokens = kind === 'session' ? 78901 : 78902;
      const marker = `"asDouble":${tokens}`;
      const target = await project();
      await sendTurn(target);
      await expect.poll(() => collected.some((body) => body.includes(marker))).toBe(true);
      await environment.runCli(['erase', `--${kind}`, kind === 'session' ? target.sessionId : target.projectId]);
      const before = collected.length;
      // A witness turn of another project, whose batch the collector refuses too: once it has been sent again, the exporter has retried
      // after the erasure, and the erased copies were not part of it.
      tokens = kind === 'session' ? 78911 : 78912;
      const witness = `"asDouble":${tokens}`;
      await sendTurn(await project());
      await expect.poll(() => collected.slice(before).filter((body) => body.includes(witness)).length).toBeGreaterThanOrEqual(2);
      expect(collected.slice(before).some((body) => body.includes(marker))).toBe(false);
    } finally {
      tokens = 40;
    }
  }, 180_000);
});
