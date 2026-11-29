import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
let mode: 'ok' | 'hang' | 'disconnect' | 'fail' = 'ok';
let tokens = 40;
let releaseProvider: (() => void) | undefined;
let providerStarted: (() => void) | undefined;
let holdProvider = false;
const collected: string[] = [];
const answer = 'Risposta privata Ada example@example.test sk-private-secret';
const provider = createServer((request, response) => {
  request.resume();
  request.on('end', () => {
    const send = () => {
      const args = JSON.stringify({ conceptId: 'node-a', intent: 'Check understanding', presentation: { message: answer }, response: { kind: 'free_text' } });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: 'ask', arguments: args } }] }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: tokens, completion_tokens: 9, total_tokens: tokens + 9 } })}\n\n`);
      response.end('data: [DONE]\n\n');
    };
    if (holdProvider) { releaseProvider = send; providerStarted?.(); }
    else send();
  });
});
const collector = createServer((request, response) => {
  let body = '';
  request.on('data', (part: Buffer) => { body += part.toString(); });
  request.on('end', () => {
    collected.push(body);
    collector.emit('diagnostic-batch');
    if (mode === 'disconnect') request.socket.destroy();
    else if (mode !== 'hang') { response.writeHead(mode === 'fail' ? 503 : 200); response.end('{}'); }
  });
});
async function listen(server: typeof provider) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Server did not bind.');
  return address.port;
}
async function choose(enabled: boolean) {
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: enabled, quality: false, content: false } });
}
async function project() {
  const created = await client.createProject({ commandId: newCommandId(), topic: 'Private name Ada', goal: { expectedKnowledge: 'Private goal', expectedCapabilities: 'Private text' } });
  await readFact(created.projectId, created.seq, 'project_created');
  const activation = await client.activateSession(created.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId: created.projectId, sessionId: activation.refs.sessionId! };
}
async function readFact(projectId: string, after: number, name: string) {
  const response = await fetch(`${environment.baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`, { headers: { cookie }, signal: AbortSignal.timeout(15_000) });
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
async function sendTurn(target: { projectId: string; sessionId: string }) {
  const previous = (await client.getProject(target.projectId)).conversation?.entries.length ?? 0;
  const started = performance.now();
  const receipt = await client.sendTutorMessage(target.projectId, { commandId: newCommandId(), sessionId: target.sessionId, expectedActivationVersion: 1, text: 'Learner private name Ada and sk-private-secret' });
  expect(receipt.status).toBe('completed');
  const transcript = await readFact(target.projectId, receipt.seq, 'conversation_updated');
  const snapshot = await client.getProject(target.projectId);
  expect(snapshot.conversation?.entries).toHaveLength(previous + 2);
  expect(snapshot.conversation?.entries.at(-1)?.text).toBe(answer);
  expect(transcript).toContain(answer);
  return performance.now() - started;
}

beforeAll(async () => {
  const providerPort = await listen(provider);
  const collectorPort = await listen(collector);
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, telemetryDestination: `http://127.0.0.1:${collectorPort}` });
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init) => {
    const headers = new Headers(init?.headers); if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie'); if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i02-load@example.test', password: 'a-long-i02-password', birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${providerPort}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpoint = credentials.find((entry) => entry.kind === 'provider_endpoint');
  if (!endpoint) throw new Error('Missing provider credential.');
  await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
}, 120_000);
afterAll(async () => {
  releaseProvider?.();
  await environment?.close();
  for (const server of [provider, collector]) {
    if (!server.listening) continue;
    const closed = once(server, 'close'); server.closeAllConnections(); server.close(); await closed;
  }
}, 60_000);

describe('I02 public API latency and isolation', () => {
  it('keeps matched on/off turns within declared shared-sandbox measurement noise', async () => {
    const off = await project(); const on = await project();
    await choose(false); await sendTurn(off); await sendTurn(on); // Warm API/SSE and provider paths before measuring.
    mode = 'hang';
    const disabled: number[] = []; const enabled: number[] = [];
    for (let i = 0; i < 6; i++) {
      const received = once(collector, 'diagnostic-batch');
      await choose(i % 2 === 0);
      const first = await sendTurn(i % 2 === 0 ? on : off);
      if (i % 2 === 0) await received;
      await choose(i % 2 !== 0);
      const second = await sendTurn(i % 2 === 0 ? off : on);
      if (i % 2 !== 0) await received;
      enabled.push(i % 2 === 0 ? first : second); disabled.push(i % 2 === 0 ? second : first);
    }
    const meanOff = disabled.reduce((sum, value) => sum + value, 0) / disabled.length;
    const meanOn = enabled.reduce((sum, value) => sum + value, 0) / enabled.length;
    // This shared Boat host has compilation, PostgreSQL and scheduler contention; resolution is 1000 ms,
    // declared in advance, not inferred from the enabled runs. This is not a production latency SLO.
    console.info(JSON.stringify({ measurement: 'I02 matched API/SSE turns', n: 6, noiseMs: 1_000, meanOff, meanOn }));
    expect(Math.abs(meanOn - meanOff)).toBeLessThan(1_000);
    expect(collected.length).toBeGreaterThan(0);
  }, 120_000);

  it('does not begin a batch while the provider turn is active, then survives interrupted collection', async () => {
    await choose(true); mode = 'ok';
    const target = await project();
    holdProvider = true;
    const { promise: providerReached, resolve } = Promise.withResolvers<void>();
    providerStarted = resolve;
    const pending = sendTurn(target);
    await providerReached;
    const before = collected.length;
    await delay(2_500);
    expect(collected).toHaveLength(before);
    holdProvider = false; releaseProvider?.(); releaseProvider = undefined;
    await pending;
    mode = 'disconnect';
    await sendTurn(target);
    // The exporter flushes on a 1 s interval once no turn is active; vitest's default poll deadline is also 1 s.
    await expect.poll(() => collected.length, { timeout: 10_000 }).toBeGreaterThan(before);
    const payload = collected.join('\n');
    for (const forbidden of ['Ada', 'i02-load@example.test', 'sk-private-secret', 'Private goal', answer, target.projectId, target.sessionId]) expect(payload).not.toContain(forbidden);
  }, 60_000);

  it.each(['session', 'project'] as const)('does not retry copies after targeted %s erasure', async (kind) => {
    await choose(true); mode = 'fail'; tokens = kind === 'session' ? 78901 : 78902;
    const marker = `\"asDouble\":${tokens}`;
    const target = await project();
    await sendTurn(target);
    await expect.poll(() => collected.some((body) => body.includes(marker)), { timeout: 10_000 }).toBe(true);
    await environment.runCli(['erase', `--${kind}`, kind === 'session' ? target.sessionId : target.projectId]);
    const before = collected.length;
    await delay(3_000);
    expect(collected.slice(before).some((body) => body.includes(marker))).toBe(false);
    tokens = 40;
  }, 60_000);
});
