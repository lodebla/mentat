// FIXTB: regression tests for tutor-B finding 7 (the turn that the queue drain creates must stream like any other turn,
// after a completion and after a stop) and for the Tutor turn's own provider authorization (same pattern as E11 finding 1).
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createDatabase } from '../packages/db/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const askArguments = (message: string) => ({ conceptId: 'node-a', intent: 'Check', presentation: { message }, response: { kind: 'free_text' } });
/** What the controlled Tutor does with its next invocation: answer at once, hold the whole answer, or stream a prefix and hold the rest. */
type Plan = { hold: { arrived: () => void; release: Promise<void> } } | { stream: { prefix: string; sent: () => void; release: Promise<void> } };

let environment: TestEnvironment;
let client: MentatClient;
let baseUrl = '';
let cookie = '';
let endpointCredentialId = '';
const plans: Plan[] = [];
const byModel: Record<string, number> = {};

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const payload = JSON.parse(body) as { model: string; tools?: { function: { name: string } }[] };
    if (!(payload.tools ?? []).some((tool) => tool.function.name === 'ask')) { response.writeHead(500); response.end(); return; }
    byModel[payload.model] = (byModel[payload.model] ?? 0) + 1;
    const plan = plans.shift();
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
  const response = await fetch(`${baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`, { headers: { cookie }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) });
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

async function startStudy(topic: string): Promise<{ projectId: string; sessionId: string }> {
  const creation = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Understand replicas', expectedCapabilities: 'Reason about lag' } });
  await waitForEvent(creation.projectId, creation.seq, 'project_created');
  const activation = await client.activateSession(creation.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId: creation.projectId, sessionId: activation.refs.sessionId! };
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
    const { projectId, sessionId } = await startStudy('Successor after completion');
    const firstArrived = Promise.withResolvers<void>();
    const firstRelease = Promise.withResolvers<void>();
    const secondSent = Promise.withResolvers<void>();
    const secondRelease = Promise.withResolvers<void>();
    plans.push({ hold: { arrived: firstArrived.resolve, release: firstRelease.promise } }, { stream: { prefix: 'Che cosa succede', sent: secondSent.resolve, release: secondRelease.promise } });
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
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 40_000 }).toBe('idle');
  }, 120_000);

  it('streams the turn that the queue creates when the learner stops the previous one', async () => {
    const { projectId, sessionId } = await startStudy('Successor after stop');
    const firstSent = Promise.withResolvers<void>();
    const firstRelease = Promise.withResolvers<void>();
    const secondSent = Promise.withResolvers<void>();
    const secondRelease = Promise.withResolvers<void>();
    plans.push({ stream: { prefix: 'Che cosa', sent: firstSent.resolve, release: firstRelease.promise } }, { stream: { prefix: 'Che cosa succede', sent: secondSent.resolve, release: secondRelease.promise } });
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
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 40_000 }).toBe('idle');
  }, 120_000);

  it('keeps the Tutor configuration whose disclosure was accepted stable until the model has answered', async () => {
    const { projectId, sessionId } = await startStudy('Tutor authorization lock');
    const before = { a: byModel['tutor-a'] ?? 0, b: byModel['tutor-b'] ?? 0 };
    const database = createDatabase(environment.databaseUrl);
    const hold = await database.pool.connect();
    let switched: Promise<unknown> = Promise.resolve();
    try {
      // Hold the acknowledgement lookup: the turn has verified nothing yet when the administrator switches the Tutor.
      await hold.query('BEGIN');
      await hold.query('LOCK TABLE provider_disclosure_acknowledgements IN ACCESS EXCLUSIVE MODE');
      await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Spiegami il ritardo' });
      await expect.poll(async () => (await database.pool.query(
        `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%provider_disclosure_acknowledgements%' AND pid <> pg_backend_pid()`,
      )).rowCount, { timeout: 30_000 }).toBeGreaterThan(0);
      switched = client.configureModel(tutorConfiguration('tutor-b'));
      // Without protection the switch lands now; with it, it waits for the turn in flight (no assertion on the wait itself).
      await Promise.race([switched.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2_000))]);
    } finally {
      await hold.query('ROLLBACK');
      hold.release();
    }
    try {
      await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 40_000 }).toBe('idle');
      await switched;
      // The turn of an accepted disclosure A is answered by A and never sent to B, which the learner has not accepted.
      expect((byModel['tutor-b'] ?? 0) - before.b).toBe(0);
      expect((byModel['tutor-a'] ?? 0) - before.a).toBe(1);
      expect((await client.getProject(projectId)).conversation?.entries.some((entry) => entry.author === 'tutor')).toBe(true);
    } finally {
      await switched.catch(() => undefined);
      await client.configureModel(tutorConfiguration('tutor-a'));
      await database.pool.end();
    }
  }, 120_000);
});
