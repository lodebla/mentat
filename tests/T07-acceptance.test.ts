// Acceptance tests of T07: stopping a turn and writing while the Tutor answers.
// They exercise only the public API (commands, project snapshot, events) with a controlled provider.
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
// Since E06 the exercise pool is refilled in background, so the latest provider request is not necessarily the Tutor's.
const lastTutorRequest = () => requests.filter((body) => ((JSON.parse(body) as { tools?: { function: { name: string } }[] }).tools ?? []).some((tool) => tool.function.name === 'ask')).at(-1);
// The stop command is `client.stopTutor(projectId, { commandId, sessionId, turnId, expectedActivationVersion })` and the message
// receipt carries `refs.turnId`.
let held: { gate: PromiseWithResolvers<void>; closed: PromiseWithResolvers<void> } | undefined;
let arrived = Promise.withResolvers<void>();
// FIXFLAKE: the barrier is for the next TUTOR request: the pool refills in background and its requests must not take it.
// `closed` settles once the held call is over at the provider: answered after the release, or dropped by the worker.
function holdNextInvocation(): { arrived: Promise<void>; release: () => void; closed: Promise<void> } {
  const gate = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  held = { gate, closed };
  return { arrived: arrived.promise, release: () => gate.resolve(), closed: closed.promise };
}
// One entry per provider invocation, consumed before `scripts`: an HTTP status to fail with, or 'ok'.
const faults: (number | 'ok')[] = [];

// FIXFLAKE: preparation requests are answered from what each one asks (its item id, target and level), never from the shared script, so that the background pool
// cannot take the answer of the explicit preparation. While the gate is on, those of every preparation but the explicit one wait: the pool stays as it was.
const backgroundGate: { on: boolean; explicit: PromiseWithResolvers<string>; release: PromiseWithResolvers<void> } = { on: false, explicit: Promise.withResolvers<string>(), release: Promise.withResolvers<void>() };
const preparationItem = (itemId: string, targetId: string, level: number) => ({
  itemId, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level, type: 'multiple_choice', prompt: 'Quale replica può leggere un dato vecchio?',
  options: [{ id: 'o1', text: 'Replica in ritardo', correct: true }, { id: 'o2', text: 'Replica allineata', correct: false }, { id: 'o3', text: 'Nessuna', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
});
const textOf = (content: string | { text?: string }[]) => typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', async () => {
    requests.push(body);
    const payload = JSON.parse(body) as { tools?: { function: { name: string } }[]; messages?: { role: string; content: string | { text?: string }[] }[] };
    const offered = payload.tools ?? [];
    const asks = (name: string) => offered.some((tool) => tool.function.name === name);
    const toolName = ['submit_exercise_draft', 'submit_solver_feedback', 'submit_exercise_decision'].find(asks);
    const preparation = toolName === 'submit_exercise_draft' || toolName === 'submit_exercise_decision' ? JSON.parse(textOf(payload.messages!.findLast((entry) => entry.role === 'user')!.content)) as { itemId?: string; targetId?: string; level?: number; draft?: { itemId: string } } : undefined;
    const generator = offered.some((tool) => tool.function.name === 'explain') ? undefined : offered.find((tool) => /artifact|diagram/i.test(tool.function.name));
    // When armed, the provider keeps the invocation open until the test releases it.
    if (held && asks('explain')) {
      const { gate, closed } = held;
      held = undefined;
      response.on('close', () => closed.resolve());
      arrived.resolve();
      arrived = Promise.withResolvers<void>();
      await gate.promise;
    }
    if (backgroundGate.on && toolName === 'submit_exercise_draft' && preparation?.itemId !== await backgroundGate.explicit.promise) await backgroundGate.release.promise;
    const fault = faults.shift() ?? 'ok';
    if (fault !== 'ok') {
      response.writeHead(fault, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: fault === 401 ? 'Invalid credentials' : 'Provider temporarily unavailable' } }));
      return;
    }
    const script = toolName === 'submit_exercise_draft'
      ? [{ name: toolName, args: { item: preparationItem(preparation!.itemId!, preparation!.targetId!, preparation!.level!) } }]
      : toolName === 'submit_solver_feedback'
        ? [{ name: toolName, args: { answer: 'Replica in ritardo', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false } }]
        : toolName === 'submit_exercise_decision'
          ? [{ name: toolName, args: { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation!.draft } }]
          : generator
      ? [{ name: generator.function.name, args: { type: 'diagram', source: 'flowchart LR\n  primario[Primario] --> replica[Replica]', semanticSummary: 'Il primario invia le scritture alla replica.' } }]
      : scripts.shift() ?? [ask];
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
    // Once the held call is over at the provider, only its late answer could still be committed: a short grace lets a wrong commit show.
    await invocation.closed;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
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

    // A stop is not a provider failure, even for a request to recover the current turn.
    await expect(client.retryTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 }))
      .rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    await expect(client.retryTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, expectedTurnId: command.turnId }))
      .rejects.toMatchObject({ status: 409, details: { conflictType: 'tutor_turn_changed' } });
    expect((await client.getProject(projectId)).conversation).toEqual(conversation);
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
    await expect.poll(async () => ((await client.getProject(projectId)).conversation?.entries ?? []).filter((entry) => entry.author === 'tutor' && entry.action !== undefined).length, { timeout: 120_000 }).toBeGreaterThanOrEqual(2);
    const entries = (await client.getProject(projectId)).conversation?.entries ?? [];
    // The first turn ended with its action, then the queued message started the next one by itself.
    expect(entries.filter((entry) => entry.author === 'tutor' && entry.action !== undefined).map((entry) => entry.action)).toEqual(['ask', 'explain']);
    expect(entries.filter((entry) => entry.author === 'learner').map((entry) => entry.text)).toEqual(['Prima domanda', 'Aggiungo un dettaglio']);
    expect(requests.slice(firstRequest)).toHaveLength(2);
    expect(requests[firstRequest + 1]).toContain('Aggiungo un dettaglio');
    expect(JSON.stringify(entries)).not.toContain('"queued"');
  }, 120_000);

  it('reports an already committed action without a new fact and enforces session/version boundaries', async () => {
    const { projectId, sessionId } = await startStudy('Commit before stop');
    const sent = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Prima azione' });
    await waitForEvent(projectId, sent.seq, 'conversation_updated');
    const before = await client.getProject(projectId);
    const command = { commandId: newCommandId(), sessionId, turnId: sent.refs.turnId!, expectedActivationVersion: 1 };
    const stopped = await client.stopTutor(projectId, command);
    expect(stopped.result).toBe('turno già concluso');
    expect(await client.stopTutor(projectId, command)).toEqual(stopped);
    expect(await client.getProject(projectId)).toEqual(before);
    await expect(client.stopTutor(projectId, { ...command, expectedActivationVersion: 2 })).rejects.toMatchObject({ code: 'command_id_reused' });
    await expect(client.stopTutor(projectId, { ...command, commandId: newCommandId(), expectedActivationVersion: 2 })).rejects.toMatchObject({ code: 'stale' });
    const other = await startStudy('Other session');
    await expect(client.stopTutor(other.projectId, { ...command, commandId: newCommandId(), sessionId: other.sessionId })).rejects.toMatchObject({ status: 404 });
    expect((await client.getProject(projectId)).conversation?.entries).toEqual(before.conversation?.entries);
  });

  it('delivers concurrent duplicate-safe queued messages as one ordered batch and links asks only forwards', async () => {
    const { projectId, sessionId } = await startStudy('Concurrent batch');
    await say(projectId, sessionId, 'Apri una domanda');
    const firstAsk = (await client.getProject(projectId)).conversation!.entries.at(-1)!;
    const invocation = holdNextInvocation();
    const firstRequest = requests.length;
    const answered = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Aiutami: non so rispondere' });
    await invocation.arrived;
    try {
      const commands = ['Un dettaglio — uno\nseconda riga', 'Un dettaglio — due'].map((text) => ({ commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text }));
      const [a, b, duplicate] = await Promise.all([
        client.sendTutorMessage(projectId, commands[0]!),
        client.sendTutorMessage(projectId, commands[1]!),
        client.sendTutorMessage(projectId, commands[0]!),
      ]);
      expect(duplicate).toEqual(a);
      const receipts = [a, b].sort((left, right) => left.seq - right.seq);
      const before = (await client.getProject(projectId)).conversation!.entries;
      expect(before.find((entry) => entry.entryId === answered.refs.entryId)?.replyToEntryId).toBe(firstAsk.entryId);
      expect(before.filter((entry) => entry.delivery === 'queued').map((entry) => entry.entryId)).toEqual(receipts.map((receipt) => receipt.refs.entryId));
      expect(requests.slice(firstRequest)).toHaveLength(1);
      scripts.push([ask], [{ name: 'explain', args: { conceptId: 'node-a', intent: 'Rispondere', presentation: { message: 'Spiegazione del batch ordinato.' } } }]);
      invocation.release();
      await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 120_000 }).toBe('idle');
      const snapshot = await client.getProject(projectId);
      const entries = snapshot.conversation!.entries;
      expect(entries.filter((entry) => entry.delivery === 'queued')).toEqual([]);
      expect(requests.slice(firstRequest)).toHaveLength(2);
      const nextRequest = requests[firstRequest + 1]!;
      const queuedTexts = receipts.map((receipt) => entries.find((entry) => entry.entryId === receipt.refs.entryId)!.text);
      expect(nextRequest.indexOf(queuedTexts[0]!.split('\n')[0]!)).toBeLessThan(nextRequest.indexOf(queuedTexts[1]!.split('\n')[0]!));
      const secondAsk = entries.filter((entry) => entry.action === 'ask').at(-1)!;
      // Links only go forwards: no queued message answers the ask that came after it. The typed help got no verdict, so it is no
      // answer: the first ask is still open, and the queued messages are reply candidates for it (LEARNQA).
      expect(entries.filter((entry) => receipts.some((receipt) => receipt.refs.entryId === entry.entryId)).map((entry) => ({ before: entry.seq < secondAsk.seq, replyTo: entry.replyToEntryId })))
        .toEqual([{ before: true, replyTo: firstAsk.entryId }, { before: true, replyTo: firstAsk.entryId }]);
      await say(projectId, sessionId, 'Ancora aiuto, per favore');
      expect((await client.getProject(projectId)).conversation!.entries.find((entry) => entry.text === 'Ancora aiuto, per favore')?.replyToEntryId).toBe(secondAsk.entryId);
      const history = await client.getProjectEventHistory(projectId, undefined, 100);
      // The duplicate added no effect: the command caused one conversation update and, since V06, its one study activity fact.
      expect(history.events.filter((event) => event.causedBy === commands[0]!.commandId).map((event) => event.type).sort()).toEqual(['conversation_updated', 'study_activity_recorded']);
      expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session erased.');
      const erasedHistory = JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100));
      for (const command of commands) expect(erasedHistory).not.toContain(command.text.split('\n')[0]);
      expect(erasedHistory).not.toContain(firstAsk.entryId);
      expect((await client.getProject(projectId)).conversation?.entries).toEqual([]);
    } finally { invocation.release(); }
  }, 180_000);

  it.each(['retry', 'message'] as const)('keeps the failed turn queue durable until an explicit %s', async (resume) => {
    const { projectId, sessionId } = await startStudy(`Failure queue ${resume}`);
    const invocation = holdNextInvocation();
    const firstRequest = requests.length;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Turno che fallisce' });
    await invocation.arrived;
    try {
      const queued = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Da conservare in coda' });
      faults.push(401);
      invocation.release();
      await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 120_000 }).toBe('failed');
      expect((await client.getProject(projectId)).conversation?.entries.find((entry) => entry.entryId === queued.refs.entryId)?.delivery).toBe('queued');
      await environment.killWeb();
      await environment.restart();
      baseUrl = environment.baseUrl!;
      client = new MentatClient({ baseUrl, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
      expect((await client.getProject(projectId)).conversation?.entries.find((entry) => entry.entryId === queued.refs.entryId)?.delivery).toBe('queued');
      expect(requests.slice(firstRequest)).toHaveLength(1);
      const command = { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 };
      const resumed = resume === 'retry' ? await client.retryTutor(projectId, command) : await client.sendTutorMessage(projectId, { ...command, text: 'Nuovo messaggio esplicito' });
      await waitForEvent(projectId, resumed.seq, 'conversation_updated');
      const entries = (await client.getProject(projectId)).conversation!.entries;
      expect(entries.find((entry) => entry.entryId === queued.refs.entryId)?.delivery).toBe('delivered');
      expect(entries.filter((entry) => entry.text === 'Da conservare in coda')).toHaveLength(1);
      expect(requests.slice(firstRequest)).toHaveLength(2);
      expect(lastTutorRequest()).toContain('Da conservare in coda');
      if (resume === 'message') expect(lastTutorRequest()!.indexOf('Da conservare in coda')).toBeLessThan(lastTutorRequest()!.indexOf('Nuovo messaggio esplicito'));
    } finally { invocation.release(); }
  }, 180_000);

  it('starts the queued batch immediately after stop, without committing the cancelled action', async () => {
    const { projectId, sessionId } = await startStudy('Stop drains queue');
    const invocation = holdNextInvocation();
    const firstRequest = requests.length;
    const sent = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Interrompi questa risposta' });
    await invocation.arrived;
    try {
      await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Leggi questo dopo lo stop' });
      await client.stopTutor(projectId, { commandId: newCommandId(), sessionId, turnId: sent.refs.turnId!, expectedActivationVersion: 1 });
      await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.filter((entry) => entry.action).length, { timeout: 120_000 }).toBe(1);
      const entries = (await client.getProject(projectId)).conversation!.entries;
      expect(entries.filter((entry) => entry.interruptionReason === 'fermata da te')).toHaveLength(1);
      expect(entries.filter((entry) => entry.delivery === 'queued')).toEqual([]);
      expect(requests.slice(firstRequest)).toHaveLength(2);
      expect(lastTutorRequest()).toContain('Leggi questo dopo lo stop');
      invocation.release();
    } finally { invocation.release(); }
  }, 180_000);

  it('keeps queued messages behind an exercise and delivers them on the first turn after its outcome', async () => {
    const { projectId, sessionId } = await startStudy('Exercise holds queue');
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find((entry) => entry.kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    const performanceId = crypto.randomUUID();
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Comprendere le repliche' }] });
    scripts.push([{ name: 'propose_roadmap', args: {
      version: '1', concepts: [{ id: 'node-a', title: 'Repliche', estimatedMinutes: 30, prerequisiteIds: [] }],
      targets: [1, 2, 3].map((number) => ({ id: `t${number}`, conceptId: 'node-a', revision: '1', statement: `Riconoscere il ritardo ${number}`, requiredLevel: 2 })),
      performances: [{ id: performanceId, description: 'Comprendere le repliche', conceptIds: ['node-a'] }],
    } }]);
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status !== 'pending', { timeout: 120_000 }).toBe(true);
    const roadmap = (await client.getProject(projectId)).roadmap;
    expect(roadmap?.status, JSON.stringify(roadmap)).toBe('proposed');
    // The pool refills in background after the approval: the gate is armed before it, so its jobs wait at their first request while the
    // explicit preparation runs and the Tutor turn is observed; the finally lets them go whatever fails.
    backgroundGate.on = true;
    try {
      await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
      // The refill has been registered before the explicit command: it comes first in the snapshot, which is why the explicit preparation is followed by its workId.
      await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.length ?? 0, { timeout: 120_000 }).toBeGreaterThan(0);
      const prepared = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
      backgroundGate.explicit.resolve(prepared.refs.workId!);
      const explicitStatus = async () => (await client.getProject(projectId)).exercisePreparations?.find((entry) => entry.workId === prepared.refs.workId)?.status;
      await expect.poll(explicitStatus, { timeout: 120_000 }).toBe('admitted');
      const invocation = holdNextInvocation();
      const sent = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Fammi provare' });
      await invocation.arrived;
      try {
        const queued = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Da leggere dopo la prova' });
        scripts.push([{ name: 'exercise', args: { conceptId: 'node-a', intent: 'Verificare', presentation: { message: 'Prova questo esercizio.' }, knowledgeTarget: 't1' } }]);
        invocation.release();
        await expect.poll(async () => (await client.getProject(projectId)).exercises?.[0]?.phase, { timeout: 120_000 }).toBe('awaiting_answer');
        // The administration may register a refill of the pool (its job waits at the gate): the snapshot is compared once that has been committed, so that only the stop could change it.
        let previous = '';
        await expect.poll(async () => { const current = JSON.stringify(await client.getProject(projectId)); const quiet = current === previous; previous = current; return quiet; }, { timeout: 120_000, interval: 500 }).toBe(true);
        const before = await client.getProject(projectId);
        const exerciseId = before.exercises![0]!.exerciseId;
        expect(before.conversation?.entries.find((entry) => entry.entryId === queued.refs.entryId)?.delivery).toBe('queued');
        expect((await client.stopTutor(projectId, { commandId: newCommandId(), sessionId, turnId: sent.refs.turnId!, expectedActivationVersion: 1 })).result).toBe('turno già concluso');
        expect(await client.getProject(projectId)).toEqual(before);
        await expect(client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Aiuto durante la prova' })).rejects.toMatchObject({ code: 'conflict' });
        await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
        await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
        await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 120_000 }).toBe('evaluated');
        // T09: the outcome itself starts the first Tutor turn, which takes the queued message together with the outcome.
        await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.find((entry) => entry.entryId === queued.refs.entryId)?.delivery, { timeout: 120_000 }).toBe('delivered');
        await expect.poll(() => lastTutorRequest() ?? '', { timeout: 120_000 }).toContain('Da leggere dopo la prova');
        await say(projectId, sessionId, 'Riprendiamo dopo l’esito');
      } finally { invocation.release(); }
    } finally {
      // A failure before the explicit preparation leaves the background jobs waiting for its id: they get one that is nobody's.
      backgroundGate.explicit.resolve('');
      backgroundGate.release.resolve();
    }
  }, 300_000);

  it.each(['session', 'project'] as const)('erases queued text and ask links with its %s', async (target) => {
    const { projectId, sessionId } = await startStudy(`Erase queued ${target}`);
    await say(projectId, sessionId, 'Domanda da cancellare');
    const invocation = holdNextInvocation();
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Risposta collegata da cancellare' });
    await invocation.arrived;
    try {
      const queued = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Segreto in coda da cancellare' });
      expect((await client.getProject(projectId)).conversation?.entries.find((entry) => entry.entryId === queued.refs.entryId)?.delivery).toBe('queued');
      expect(await environment.runCli(['erase', `--${target}`, target === 'session' ? sessionId : projectId])).toBe(target === 'session' ? 'Session erased.' : 'Project erased.');
      if (target === 'project') await expect(client.getProject(projectId)).rejects.toMatchObject({ status: 404 });
      else {
        expect((await client.getProject(projectId)).conversation?.entries).toEqual([]);
        const history = JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100));
        expect(history).not.toContain('Segreto in coda da cancellare');
        expect(history).not.toContain('Risposta collegata da cancellare');
      }
    } finally { invocation.release(); }
  });

  it('drains the queue after explain with a generated diagram, without waiting for the artifact job', async () => {
    const { projectId, sessionId } = await startStudy('Diagram and queued follow-up');
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find((entry) => entry.kind === 'provider_endpoint')!.credentialId;
    await client.configureModel({ role: 'artifact_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    const generatorDisclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'artifact_generator');
    if (!generatorDisclosure) throw new Error('Missing artifact generator disclosure.');
    await client.acknowledgeProviderDisclosure({ role: generatorDisclosure.role as 'tutor', disclosureId: generatorDisclosure.disclosureId });
    const invocation = holdNextInvocation();
    const firstRequest = requests.length;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Mostra il flusso delle scritture' });
    await invocation.arrived;
    try {
      const queued = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Spiega anche il ritardo' });
      scripts.push([{ name: 'explain', args: { conceptId: 'node-a', intent: 'Mostrare il flusso', presentation: {
        message: 'La replica riceve le scritture dal primario.', artifacts: [{ type: 'diagram', goal: 'Flusso dal primario alla replica' }],
      } } }], [ask]);
      invocation.release();
      await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.filter((entry) => entry.action).map((entry) => entry.action), { timeout: 120_000 }).toEqual(['explain', 'ask']);
      const conversation = (await client.getProject(projectId)).conversation!;
      expect(conversation.entries.find((entry) => entry.entryId === queued.refs.entryId)?.delivery).toBe('delivered');
      const tutorRequests = requests.slice(firstRequest).filter((body) => {
        const payload = JSON.parse(body) as { tools: { function: { name: string } }[] };
        return payload.tools.some((tool) => tool.function.name === 'ask');
      });
      expect(tutorRequests).toHaveLength(2);
      expect(tutorRequests[1]).toContain('Spiega anche il ritardo');
      await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.find((entry) => entry.action === 'explain')?.artifacts?.[0]?.status, { timeout: 120_000 }).toBe('ready');
      expect((await client.getProject(projectId)).conversation?.entries.find((entry) => entry.action === 'explain')?.artifacts?.[0]?.semanticSummary).toBe('Il primario invia le scritture alla replica.');
    } finally { invocation.release(); }
  }, 180_000);
});
