// FIXTB: regression tests for tutor-B finding 7 (the turn that the queue drain creates must stream like any other turn,
// after a completion and after a stop) and for the Tutor turn's own provider authorization (same pattern as E11 finding 1).
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const askArguments = (message: string) => ({ conceptId: 'node-a', intent: 'Check', presentation: { message }, response: { kind: 'free_text' } });
/** What the controlled Tutor does with its next invocation: answer at once, hold the whole answer, or stream a prefix and hold the rest. */
type Plan = { hold: { arrived: () => void; release: Promise<void> } } | { stream: { prefix: string; sent: () => void; release: Promise<void> } };

let environment: TestEnvironment;
let client: MentatClient;
let baseUrl = '';
let cookie = '';
let endpointCredentialId = '';
/**
 * Each test's project carries a tag in its goal, which every Tutor request repeats in its context: plans and counted calls belong to
 * the project of the request, so a late turn of another test's project consumes nothing.
 */
const plans = new Map<string, Plan[]>();
const calls: { tag: string | undefined; model: string }[] = [];
const callsOf = (tag: string, model: string) => calls.filter((call) => call.tag === tag && call.model === model).length;

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const payload = JSON.parse(body) as { model: string; tools?: { function: { name: string } }[] };
    if (!(payload.tools ?? []).some((tool) => tool.function.name === 'ask')) { response.writeHead(500); response.end(); return; }
    const tag = [...plans.keys()].find((key) => body.includes(key));
    calls.push({ tag, model: payload.model });
    const plan = tag === undefined ? undefined : plans.get(tag)?.shift();
    const chunk = (delta: object, finish: string | null = null, usage?: object) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: payload.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
    const complete = (arguments_: string, headStart = 0) => {
      response.write(chunk({ tool_calls: [{ index: 0, function: { arguments: arguments_.slice(headStart) } }] }));
      response.write(chunk({}, 'tool_calls', { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 }));
      response.end('data: [DONE]\n\n');
    };
    const message = 'Che cosa succede se la replica è in ritardo?';
    const full = JSON.stringify(askArguments(message));
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    if (plan && 'stream' in plan) {
      const split = full.indexOf(plan.stream.prefix) + plan.stream.prefix.length;
      response.write(chunk({ tool_calls: [{ index: 0, id: 'call-0', type: 'function', function: { name: 'ask', arguments: full.slice(0, split) } }] }));
      plan.stream.sent();
      void plan.stream.release.then(() => complete(full, split));
      return;
    }
    const start = () => response.write(chunk({ tool_calls: [{ index: 0, id: 'call-0', type: 'function', function: { name: 'ask', arguments: '' } }] }));
    if (plan && 'hold' in plan) {
      plan.hold.arrived();
      void plan.hold.release.then(() => { start(); complete(full); });
      return;
    }
    start();
    complete(full);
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

/** Opens the event stream after `after` and returns the first `turn_snapshot` frame that names `turnId`. */
async function snapshotOf(projectId: string, after: number, turnId: string): Promise<{ turnId: string; text: string }> {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`, { headers: { cookie }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]) });
  if (!response.body) throw new Error('Event stream has no body.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  try {
    for (;;) {
      const frames = transcript.split('\n\n').filter((frame) => frame.startsWith('event: provisional') && frame.includes('"kind":"turn_snapshot"') && frame.includes(`"turnId":"${turnId}"`));
      if (frames[0]) return JSON.parse(frames[0].split('data: ')[1]!) as { turnId: string; text: string };
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`Event stream closed without a snapshot of ${turnId}: ${transcript}`);
      transcript += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
}

let studies = 0;
async function startStudy(topic: string): Promise<{ projectId: string; sessionId: string; tag: string; plan: Plan[] }> {
  const tag = `[fixtb-queue-project-${++studies}]`;
  const plan: Plan[] = [];
  plans.set(tag, plan);
  const creation = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: `Understand replicas ${tag}`, expectedCapabilities: 'Reason about lag' } });
  await waitForEvent(creation.projectId, creation.seq, 'project_created');
  const activation = await client.activateSession(creation.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId: creation.projectId, sessionId: activation.refs.sessionId!, tag, plan };
}

const tutorConfiguration = (model: string) => ({ role: 'tutor' as const, provider: 'openai-compatible' as const, api: 'openai-completions' as const, accessMode: 'local' as const, model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });

describe('FIXTB: the turn created by the queue drain and the Tutor provider authorization', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    baseUrl = environment.baseUrl ?? '';
    const code = await createBootstrapCode(environment);
    const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, email: 'fixtb-queue@example.test', password: 'a-fixtb-queue-password', birthYear: 1990 }) });
    expect(bootstrap.status).toBe(201);
    cookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    client = new MentatClient({ baseUrl, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    endpointCredentialId = credentials.find((credential) => credential.kind === 'provider_endpoint')!.credentialId;
    await client.configureModel(tutorConfiguration('tutor-a'));
    const disclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'tutor');
    if (!disclosure) throw new Error('Missing tutor disclosure.');
    await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
  }, 60_000);

  it('streams the turn that the queue creates after a completed turn, and resumes its persisted prefix after reconnecting', async () => {
    const { projectId, sessionId, plan } = await startStudy('Successor after completion');
    const firstArrived = Promise.withResolvers<void>();
    const firstRelease = Promise.withResolvers<void>();
    const secondSent = Promise.withResolvers<void>();
    const secondRelease = Promise.withResolvers<void>();
    plan.push({ hold: { arrived: firstArrived.resolve, release: firstRelease.promise } }, { stream: { prefix: 'Che cosa succede', sent: secondSent.resolve, release: secondRelease.promise } });
    try {
      const first = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Prima domanda' });
      await firstArrived.promise;
      await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Aggiungo un dettaglio' });
      firstRelease.resolve();
      await secondSent.promise;
      // The successor is the open turn of the conversation; it is not the turn that just completed.
      const successor = (await client.getProject(projectId)).conversation?.turnId;
      expect(successor).toBeDefined();
      expect(successor).not.toBe(first.refs.turnId);
      const snapshot = await snapshotOf(projectId, first.seq, successor!);
      expect(snapshot.text).toContain('Che cosa succede');
      const again = await snapshotOf(projectId, first.seq, successor!);
      expect(again.text).toBe(snapshot.text);
    } finally {
      firstRelease.resolve();
      secondRelease.resolve();
    }
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
  }, 120_000);

  it('streams the turn that the queue creates when the learner stops the previous one', async () => {
    const { projectId, sessionId, plan } = await startStudy('Successor after stop');
    const firstSent = Promise.withResolvers<void>();
    const firstRelease = Promise.withResolvers<void>();
    const secondSent = Promise.withResolvers<void>();
    const secondRelease = Promise.withResolvers<void>();
    plan.push({ stream: { prefix: 'Che cosa', sent: firstSent.resolve, release: firstRelease.promise } }, { stream: { prefix: 'Che cosa succede', sent: secondSent.resolve, release: secondRelease.promise } });
    try {
      const first = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Prima domanda' });
      await firstSent.promise;
      await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Un secondo messaggio in coda' });
      const stopped = await client.stopTutor(projectId, { commandId: newCommandId(), sessionId, turnId: first.refs.turnId!, expectedActivationVersion: 1 });
      const successor = stopped.refs.nextTurnId;
      expect(successor).toBeDefined();
      await secondSent.promise;
      const snapshot = await snapshotOf(projectId, first.seq, successor!);
      expect(snapshot.text).toContain('Che cosa succede');
      expect((await snapshotOf(projectId, first.seq, successor!)).text).toBe(snapshot.text);
    } finally {
      firstRelease.resolve();
      secondRelease.resolve();
    }
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
  }, 120_000);

  it('keeps the Tutor configuration whose disclosure was accepted stable until the model has answered', async () => {
    const { projectId, sessionId, tag, plan } = await startStudy('Tutor authorization lock');
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    plan.push({ hold: { arrived: arrived.resolve, release: release.promise } });
    let switched: Promise<unknown> = Promise.resolve();
    try {
      await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Spiegami il ritardo' });
      // The model is answering (the provider holds the answer): the administrator now switches the Tutor to a model the learner has not accepted.
      await arrived.promise;
      switched = client.configureModel(tutorConfiguration('tutor-b'));
      const landed = await Promise.race([switched.then(() => true, () => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000))]);
      // The accepted disclosure keeps its configuration and endpoint unchanged until the answer is in: the switch has to wait.
      expect(landed).toBe(false);
    } finally {
      release.resolve();
    }
    try {
      await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
      await switched;
      // The turn of an accepted disclosure A is answered by A and never sent to B.
      expect(callsOf(tag, 'tutor-b')).toBe(0);
      expect(callsOf(tag, 'tutor-a')).toBe(1);
      expect((await client.getProject(projectId)).conversation?.entries.some((entry) => entry.author === 'tutor')).toBe(true);
    } finally {
      await switched.catch(() => undefined);
      await client.configureModel(tutorConfiguration('tutor-a'));
    }
  }, 120_000);
});
