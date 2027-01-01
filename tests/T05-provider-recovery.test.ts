import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { STUDY_STRATEGIES } from '../packages/engine/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import { tutorRequestContext } from '../packages/testing/src/tutor-requests';
import { unassignedSuggestion } from './fixtures/study';

type Call = { name: string; args: object };
type Reply = { calls?: Call[]; status?: number; message?: string; retryAfter?: string; interrupt?: boolean; gate?: Promise<void> };
const ask: Call = { name: 'ask', args: { conceptId: 'node-a', intent: 'Ragionare', presentation: { message: 'Quale replica leggeresti?' }, response: { kind: 'free_text' } } };
const replies: Reply[] = [];
const requests: string[] = [];
const responses = new Set<ServerResponse>();
const provider = createServer((request, response) => {
  responses.add(response);
  response.on('close', () => responses.delete(response));
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    requests.push(body);
    const reply = replies.shift() ?? {};
    if (reply.status) {
      response.writeHead(reply.status, { 'content-type': 'application/json', ...(reply.retryAfter ? { 'retry-after': reply.retryAfter } : {}) });
      response.end(JSON.stringify({ error: { message: reply.message ?? 'Provider temporarily unavailable' } }));
      return;
    }
    const calls = (reply.calls ?? [ask]).map((call, index) => ({ index, id: `call-${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }));
    const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (reply.interrupt) {
      response.write(chunk({ tool_calls: [{ index: 0, id: 'partial', type: 'function', function: { name: 'explain', arguments: '{"conceptId":"node-a","intent":"Spiegare","presentation":{"message":"La replica parziale' } }] }));
    } else response.write(chunk(calls.length ? { tool_calls: calls } : { content: 'Nessuna azione' }));
    void (reply.gate ?? Promise.resolve()).then(() => {
      if (reply.interrupt) { response.destroy(); return; }
      response.write(chunk({}, calls.length ? 'tool_calls' : 'stop'));
      response.end('data: [DONE]\n\n');
    });
  });
});

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
let now = new Date('2026-06-01T12:00:00.000Z');
let limitsDirectory = '';
let limitsFile = '';
let endpointUrl = '';
let endpointId = '';
const limits = JSON.parse(readFileSync(new URL('../config/limits.json', import.meta.url), 'utf8')) as Record<string, unknown>;

function authenticatedClient() {
  return new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init) => {
    const headers = new Headers(init?.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    cookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? cookie;
    return response;
  } });
}

async function study(topic: string) {
  const creation = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Repliche', expectedCapabilities: 'Ragionare sul ritardo' } });
  await expect.poll(async () => (await client.getProject(creation.projectId)).status, { timeout: 120_000 }).toBe('ready');
  const activation = await client.activateSession(creation.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId: creation.projectId, sessionId: activation.refs.sessionId!, expectedActivationVersion: 1 };
}
async function settled(projectId: string) {
  await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 120_000 }).not.toBe('responding');
  return (await client.getProject(projectId)).conversation!;
}

describe('T05 provider recovery through the public API', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind');
    endpointUrl = `http://127.0.0.1:${address.port}/v1`;
    limitsDirectory = mkdtempSync(join(tmpdir(), 'mentat-t05-limits-'));
    limitsFile = join(limitsDirectory, 'limits.json');
    writeFileSync(limitsFile, JSON.stringify(limits));
    const previousLimits = process.env.MENTAT_LIMITS_FILE;
    process.env.MENTAT_LIMITS_FILE = limitsFile;
    try {
      environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => now } });
    } finally {
      if (previousLimits === undefined) delete process.env.MENTAT_LIMITS_FILE;
      else process.env.MENTAT_LIMITS_FILE = previousLimits;
    }
    client = authenticatedClient();
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 't05-recovery@example.test', password: 'a-t05-recovery-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((entry) => entry.kind === 'provider_endpoint')!;
    endpointId = endpoint.credentialId;
    await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    const disclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'tutor')!;
    await client.acknowledgeProviderDisclosure({ role: 'tutor', disclosureId: disclosure.disclosureId });
  }, 120_000);
  afterAll(async () => {
    for (const response of responses) response.destroy();
    await environment?.close();
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
    if (limitsDirectory) rmSync(limitsDirectory, { recursive: true, force: true });
  }, 60_000);

  it('keeps interrupted text as a pedagogical entry and puts the automatic repetition underneath', async () => {
    const focus = await study('Interrupted stream');
    const release = Promise.withResolvers<void>();
    const first = requests.length;
    replies.push({ interrupt: true, gate: release.promise }, {});
    try {
      await client.sendTutorMessage(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1, text: 'Come funziona?' });
      // A checkpoint, not an arbitrary delay, controls when the provider breaks its stream.
      const stream = await fetch(`${environment.baseUrl}/api/projects/${focus.projectId}/events?after=0&protocol=1`, { headers: { cookie }, signal: AbortSignal.timeout(30_000) });
      const reader = stream.body!.getReader();
      let text = '';
      try {
        while (!text.includes('La replica parziale')) text += new TextDecoder().decode((await reader.read()).value);
      } finally { await reader.cancel(); }
      release.resolve();
      const conversation = await settled(focus.projectId);
      expect(conversation.status).toBe('idle');
      expect(conversation.entries.filter((entry) => entry.author === 'tutor')).toEqual([
        expect.objectContaining({ text: 'La replica parziale', interrupted: true }),
        expect.objectContaining({ text: 'Quale replica leggeresti?', action: 'ask' }),
      ]);
      expect(requests.slice(first)).toHaveLength(2);
    } finally { release.resolve(); }
  }, 120_000);

  it('shows a certain rejection as a bounded busy wait without spending the fault repetition', async () => {
    const focus = await study('Busy provider');
    const first = requests.length;
    replies.push({ status: 429, retryAfter: '2' }, { status: 503 }, {});
    const receipt = await client.sendTutorMessage(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1, text: 'Attendo' });
    const stream = await fetch(`${environment.baseUrl}/api/projects/${focus.projectId}/events?after=${receipt.seq}&protocol=1`, { headers: { cookie }, signal: AbortSignal.timeout(30_000) });
    const reader = stream.body!.getReader();
    let transcript = '';
    try {
      while (!transcript.includes('\"kind\":\"provider_busy\"')) {
        const part = await reader.read();
        if (part.done) throw new Error('Stream closed before busy wait');
        transcript += new TextDecoder().decode(part.value);
      }
      expect(transcript).toContain('\"waitSeconds\":2');
    } finally { await reader.cancel(); }
    expect((await settled(focus.projectId)).status).toBe('idle');
    expect(requests.slice(first)).toHaveLength(3);
  }, 120_000);

  it.each([
    [401, 'Invalid credentials', undefined, 'Il tuo account non risponde più'],
    [400, 'Invalid model configuration', undefined, 'La configurazione del Tutor non è valida'],
    [429, 'insufficient_quota', '3600', 'Quota del tuo abbonamento esaurita: si rinnova alle 2026-06-01T13:00:00.000Z'],
    [429, 'out of credits', undefined, 'Quota del tuo abbonamento esaurita: si rinnova più tardi'],
  ])('does not repeat a permanent provider problem (%s, %s)', async (status, message, retryAfter, expected) => {
    const focus = await study(`Permanent failure ${status} ${message}`);
    const first = requests.length;
    replies.push({ status, message, ...(retryAfter ? { retryAfter } : {}) });
    await client.sendTutorMessage(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1, text: 'Cominciamo' });
    const conversation = await settled(focus.projectId);
    expect(conversation.status).toBe('failed');
    expect(conversation.message).toContain(expected);
    expect(requests.slice(first)).toHaveLength(1);
  }, 120_000);

  it.each(['61', new Date(now.getTime() + 61_000).toUTCString()])('gives up immediately if Retry-After cannot fit in sixty seconds (%s)', async (retryAfter) => {
    const focus = await study('Rejection beyond the ceiling');
    const first = requests.length;
    replies.push({ status: 429, retryAfter });
    await client.sendTutorMessage(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1, text: 'Cominciamo' });
    expect((await settled(focus.projectId)).message).toContain('Il provider è ancora occupato');
    expect(requests.slice(first)).toHaveLength(1);
  }, 120_000);

  it('does not start a wait that exceeds the remaining rejection budget', async () => {
    const focus = await study('Remaining rejection budget');
    const first = requests.length;
    replies.push({ status: 529, retryAfter: '2' }, { status: 429, retryAfter: '60' });
    await client.sendTutorMessage(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1, text: 'Attendo' });
    expect((await settled(focus.projectId)).message).toContain('Il provider è ancora occupato');
    expect(requests.slice(first)).toHaveLength(2);
  }, 120_000);

  it('keeps correction and provider fault budgets separate', async () => {
    const focus = await study('Independent budgets');
    const first = requests.length;
    replies.push({ status: 503 }, { calls: [] }, { calls: [] }, {});
    await client.sendTutorMessage(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1, text: 'Riprova bene' });
    const conversation = await settled(focus.projectId);
    expect(conversation.entries.at(-1)).toMatchObject({ action: 'ask' });
    expect(conversation.entries.filter((entry) => entry.author === 'learner').map((entry) => entry.text)).toEqual(['Riprova bene']);
    expect(requests.slice(first)).toHaveLength(4);
  }, 120_000);

  it('does not treat interrupted text as confirmed context or as one of the Tutor actions', async () => {
    const focus = await study('Confirmed explanations survive interruption');
    const explain: Call = { name: 'explain', args: { conceptId: 'node-a', intent: 'Spiegare', presentation: { message: 'Spiegazione confermata' } } };
    for (let index = 0; index < 2; index++) {
      replies.push({ calls: [explain] });
      await client.sendTutorMessage(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1, text: `Spiega ${index}` });
      await settled(focus.projectId);
    }
    const release = Promise.withResolvers<void>();
    replies.push({ interrupt: true, gate: release.promise }, { status: 503 });
    try {
      const receipt = await client.sendTutorMessage(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1, text: 'Spiega ancora' });
      const stream = await fetch(`${environment.baseUrl}/api/projects/${focus.projectId}/events?after=${receipt.seq}&protocol=1`, { headers: { cookie }, signal: AbortSignal.timeout(30_000) });
      const reader = stream.body!.getReader();
      let text = '';
      try {
        while (!text.includes('La replica parziale')) text += new TextDecoder().decode((await reader.read()).value);
      } finally { await reader.cancel(); }
      release.resolve();
      expect((await settled(focus.projectId)).status).toBe('failed');
      replies.push({ calls: [explain] });
      const first = requests.length;
      await client.retryTutor(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1 });
      const conversation = await settled(focus.projectId);
      expect(requests[first]).not.toContain('La replica parziale');
      // The interrupted text stays as an interrupted entry, never an action: the explanations are the two confirmed ones and the retried one.
      expect(conversation.entries.filter((entry) => entry.action === 'explain').map((entry) => entry.text)).toEqual(['Spiegazione confermata', 'Spiegazione confermata', 'Spiegazione confermata']);
      expect(conversation.entries.filter((entry) => entry.text === 'La replica parziale')).toEqual([expect.objectContaining({ interrupted: true })]);
    } finally { release.resolve(); }
  }, 120_000);

  it('only retries the displayed failure and never spends a click on a different turn', async () => {
    const { projectId, sessionId } = await study('Two failures in the same chat');
    const first = requests.length;
    const session = { sessionId, expectedActivationVersion: 1 };
    const fault = { status: 401, message: 'Invalid credentials' };
    replies.push(fault, fault);
    await client.sendTutorMessage(projectId, { ...session, commandId: newCommandId(), text: 'Spiega il ritardo' });
    const failed = await settled(projectId);
    expect(failed.status).toBe('failed');
    const original = { ...session, commandId: newCommandId(), failedTurnId: failed.turnId! };
    const receipt = await client.retryTutor(projectId, original);
    const second = await settled(projectId);
    expect(second).toMatchObject({ status: 'failed', turnId: receipt.workId });
    // The original receipt remains valid after completion, but another tab's old click cannot start a third turn.
    expect(await client.retryTutor(projectId, original)).toEqual(receipt);
    await expect(client.retryTutor(projectId, { ...original, failedTurnId: second.turnId! })).rejects.toMatchObject({ code: 'command_id_reused' });
    const stale = { ...original, commandId: newCommandId() };
    const conflict = { status: 409, details: { conflictType: 'tutor_turn_changed', factId: original.failedTurnId } };
    await expect(client.retryTutor(projectId, stale)).rejects.toMatchObject(conflict);
    expect(await settled(projectId)).toEqual(second);

    const gate = Promise.withResolvers<void>();
    replies.push({ gate: gate.promise });
    try {
      const current = { ...session, commandId: newCommandId(), failedTurnId: second.turnId! };
      const active = await client.retryTutor(projectId, current);
      await expect(client.retryTutor(projectId, stale)).rejects.toMatchObject(conflict);
      const same = { ...current, commandId: newCommandId() };
      expect(await client.retryTutor(projectId, same)).toEqual(active);
      gate.resolve();
      const finished = await settled(projectId);
      expect(finished).toMatchObject({ status: 'idle', turnId: active.workId });
      expect(finished.entries.filter((entry) => entry.action)).toHaveLength(1);
      expect(await client.retryTutor(projectId, same)).toEqual(active);
      await expect(client.retryTutor(projectId, { ...current, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
      expect(requests.slice(first)).toHaveLength(3);
    } finally { gate.resolve(); }
  }, 120_000);

  it('coalesces different retry command IDs while one attempt is active', async () => {
    const focus = await study('Concurrent retries');
    const first = requests.length;
    replies.push({ status: 503 }, { status: 503 });
    await client.sendTutorMessage(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1, text: 'Una sola volta' });
    const failed = await settled(focus.projectId);
    expect(failed.status).toBe('failed');
    // Two faults spend the single automatic repetition: the learner gets the generic failure and no invented action.
    expect(requests.slice(first)).toHaveLength(2);
    expect(JSON.stringify(failed)).toContain('Il Tutor non è riuscito a rispondere');
    expect(failed.entries.filter((entry) => entry.author === 'tutor' && entry.action !== undefined)).toEqual([]);
    const release = Promise.withResolvers<void>();
    replies.push({ gate: release.promise });
    try {
      const payload = { sessionId: focus.sessionId, expectedActivationVersion: 1 };
      const original = { commandId: newCommandId(), ...payload };
      const receipt = await client.retryTutor(focus.projectId, original);
      const other = { commandId: newCommandId(), ...payload };
      expect(await client.retryTutor(focus.projectId, other)).toEqual(receipt);
      expect(await client.retryTutor(focus.projectId, other)).toEqual(receipt);
      expect(await client.retryTutor(focus.projectId, original)).toEqual(receipt);
      release.resolve();
      const conversation = await settled(focus.projectId);
      expect(conversation.entries.filter((entry) => entry.author === 'learner')).toHaveLength(1);
      expect(conversation.entries.filter((entry) => entry.action)).toHaveLength(1);
      expect(requests.slice(first)).toHaveLength(3);
    } finally { release.resolve(); }
  }, 120_000);

  it('reuses confirmed read results for automatic and explicit retries', async () => {
    const focus = await study('Confirmed reads survive retry');
    const first = requests.length;
    replies.push({ calls: [{ name: 'read_node', args: { conceptId: 'node-a' } }] }, { status: 503 }, { status: 503 });
    await client.sendTutorMessage(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1, text: 'Leggi e spiega' });
    expect((await settled(focus.projectId)).status).toBe('failed');
    expect(requests[first + 2]).toContain('confirmedReads');
    expect(requests[first + 2]).toContain('Nodo non disponibile');
    await client.retryTutor(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1 });
    expect((await settled(focus.projectId)).entries.at(-1)).toMatchObject({ action: 'ask' });
    expect(requests[first + 3]).toContain('confirmedReads');
    expect(requests[first + 3]).toContain('Nodo non disponibile');
    expect(requests.slice(first)).toHaveLength(4);
  }, 120_000);

  it('repeats once after the configured silence ceiling and preserves the checkpoint', async () => {
    const focus = await study('Silence ceiling');
    const first = requests.length;
    const release = Promise.withResolvers<void>();
    // Production uses 60 seconds; the same configured timer is shortened at the system boundary.
    expect(limits.modelSilenceMs).toBe(60_000);
    writeFileSync(limitsFile, JSON.stringify({ ...limits, modelSilenceMs: 2000, tutorPartialSaveMs: 100 }));
    replies.push({ interrupt: true, gate: release.promise }, {});
    try {
      await client.sendTutorMessage(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1, text: 'Non arriva altro' });
      const conversation = await settled(focus.projectId);
      expect(conversation.status).toBe('idle');
      expect(conversation.entries.filter((entry) => entry.author === 'tutor')).toEqual([
        expect.objectContaining({ text: 'La replica parziale', interrupted: true }),
        expect.objectContaining({ action: 'ask' }),
      ]);
      expect(requests.slice(first)).toHaveLength(2);
    } finally {
      release.resolve();
      writeFileSync(limitsFile, JSON.stringify(limits));
    }
  }, 120_000);

  it('treats a connection never established as a certain rejection, not a spent fault repetition', async () => {
    const focus = await study('Connection refused');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind');
    const closed = once(provider, 'close');
    provider.close();
    provider.closeAllConnections();
    await closed;
    const first = requests.length;
    try {
      const receipt = await client.sendTutorMessage(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1, text: 'Collegati' });
      const stream = await fetch(`${environment.baseUrl}/api/projects/${focus.projectId}/events?after=${receipt.seq}&protocol=1`, { headers: { cookie }, signal: AbortSignal.timeout(30_000) });
      const reader = stream.body!.getReader();
      let transcript = '';
      try {
        while (!transcript.includes('\"kind\":\"provider_busy\"')) {
          const part = await reader.read();
          if (part.done) throw new Error('Stream closed before connection wait');
          transcript += new TextDecoder().decode(part.value);
        }
      } finally { await reader.cancel(); }
      replies.push({ status: 503 }, {});
      provider.listen(address.port, '127.0.0.1');
      await once(provider, 'listening');
      expect((await settled(focus.projectId)).entries.at(-1)).toMatchObject({ action: 'ask' });
      expect(requests.slice(first)).toHaveLength(2);
    } finally {
      if (!provider.listening) {
        provider.listen(address.port, '127.0.0.1');
        await once(provider, 'listening');
      }
    }
  }, 120_000);

  it('never automatically resends an uncertain invocation and retains its checkpoint for an explicit retry', async () => {
    const focus = await study('Uncertain invocation');
    const first = requests.length;
    const release = Promise.withResolvers<void>();
    replies.push({ interrupt: true, gate: release.promise });
    try {
      const receipt = await client.sendTutorMessage(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1, text: 'Un invio incerto' });
      const stream = await fetch(`${environment.baseUrl}/api/projects/${focus.projectId}/events?after=${receipt.seq}&protocol=1`, { headers: { cookie }, signal: AbortSignal.timeout(30_000) });
      const reader = stream.body!.getReader();
      let text = '';
      try {
        while (!text.includes('La replica parziale')) text += new TextDecoder().decode((await reader.read()).value);
      } finally { await reader.cancel(); }
      await environment.killWeb();
      release.resolve();
      await environment.restart();
      client = authenticatedClient();
      const conversation = await settled(focus.projectId);
      expect(conversation.status).toBe('failed');
      expect(conversation.message).toBe('Il Tutor non è riuscito a rispondere');
      expect(conversation.entries.filter((entry) => entry.author === 'tutor')).toEqual([
        expect.objectContaining({ text: 'La replica parziale', interrupted: true }),
      ]);
      expect(requests.slice(first)).toHaveLength(1);
      await client.retryTutor(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1 });
      const retried = await settled(focus.projectId);
      expect(retried.entries.filter((entry) => entry.author === 'learner')).toHaveLength(1);
      expect(retried.entries.filter((entry) => entry.action)).toEqual([expect.objectContaining({ action: 'ask' })]);
      expect(requests.slice(first)).toHaveLength(2);
    } finally { release.resolve(); }
  }, 120_000);

  it.each(['message', 'activity', 'critico', 'difesa', 'spiega'] as const)('commits a received durable response after a crash without a provider call or interrupted entry, and never repeats a committed action (%s)', async (mode) => {
    const focus = await study(`Received output ${mode}`);
    const start = { sessionId: focus.sessionId, expectedActivationVersion: focus.expectedActivationVersion };
    if (mode !== 'message') await client.startTutor(focus.projectId, { ...start, commandId: newCommandId() });
    const initial = mode !== 'message' ? await settled(focus.projectId) : undefined;
    const role = mode === 'difesa' ? 'critico' : mode;
    const choice = 'Leggo sempre la copia locale.';
    const text = mode === 'difesa' ? 'È meglio.' : choice;
    if (mode === 'difesa') {
      replies.push({ calls: [{ name: 'explain', args: { conceptId: 'decision', intent: 'critico', presentation: { kind: 'criterio' } } }] });
      await client.sendTutorMessage(focus.projectId, { ...start, commandId: newCommandId(), text: choice,
        teachBack: { afterTurnId: initial!.turnId!, conceptId: 'node-a', strategy: 'critico', critic: 'choice' } });
    }
    const before = mode === 'difesa' ? await settled(focus.projectId) : initial;
    const teachBack = role === 'critico' || role === 'spiega' ? { afterTurnId: before!.turnId!, conceptId: 'node-a',
      ...(role === 'critico' ? { strategy: role, critic: mode === 'difesa' ? 'answer' : 'choice' } as const : { strategy: role } as const) } : undefined;
    const explanation = mode === 'spiega'
      ? { kind: 'falso', quote: 'sempre', message: 'La replica può essere in ritardo.' }
      : mode === 'difesa' ? { kind: 'termine', quote: 'meglio' } : { kind: 'criterio' };
    const counter = { name: 'explain', args: { conceptId: role === 'critico' ? 'decision' : 'node-a', intent: role, presentation: explanation } };
    const feedback = mode === 'spiega' ? 'Da correggere: «sempre».\n\nLa replica può essere in ritardo.'
      : mode === 'difesa' ? 'Che cosa intendi in concreto con «meglio»?' : 'Qual è la ragione decisiva della tua scelta?';
    const coach = await client.getStudyCoach(focus.projectId);
    const technique = before ? 'self_explanation' : coach.active!.guidance.technique;
    const command = { ...start, commandId: newCommandId() };
    const execute = teachBack
      ? () => client.sendTutorMessage(focus.projectId, { ...command, text, teachBack })
      : before
      ? () => client.startTutor(focus.projectId, { ...command, activity: { afterTurnId: before.turnId!, conceptId: 'node-a', technique } })
      : () => client.sendTutorMessage(focus.projectId, { ...command, text: 'Un output ricevuto' });
    const first = requests.length;
    const release = Promise.withResolvers<void>();
    const database = createDatabase(environment.databaseUrl);
    const lock = await database.pool.connect();
    replies.push({ gate: release.promise, calls: teachBack ? [counter] : [ask] });
    try {
      const receipt = await execute();
      await expect.poll(() => requests[first], { timeout: 60_000 }).toContain(teachBack ? text : before ? STUDY_STRATEGIES.self_explanation.instruction : 'Un output ricevuto');
      if (teachBack) expect(tutorRequestContext(requests[first]!)).toEqual(role === 'critico'
        ? { conceptId: 'decision', choice, ...(mode === 'difesa' ? { focus: 'criterio', answer: text } : {}) } : { conceptId: 'node-a', title: 'node-a', text });
      // The database lock controls the crash boundary; all outcomes are observed through the API.
      await lock.query('BEGIN');
      await lock.query('SELECT 1 FROM projects WHERE id=$1 FOR UPDATE', [focus.projectId]);
      release.resolve();
      await expect.poll(async () => (await database.pool.query('SELECT raw_output FROM provider_attempts WHERE tutor_turn_id=$1', [receipt.refs.turnId])).rows[0]?.raw_output)
        .toEqual(teachBack ? { action: 'explain', args: { conceptId: 'node-a', intent: role, presentation: { message: feedback }, ...(role === 'critico' ? { criticMove: explanation.kind } : {}) } }
          : { action: 'ask', args: ask.args, studySuggestion: { ...unassignedSuggestion, technique, version: coach.version }, libraryGrants: [] });
      if (mode === 'spiega') {
        const { rows } = await database.pool.query('SELECT trace FROM provider_attempts WHERE tutor_turn_id=$1', [receipt.refs.turnId]);
        const trace: { kind: string; text: string }[] = rows[0].trace;
        expect(JSON.parse(trace.find((step) => step.kind === 'raw_output')!.text).length).toBe(JSON.stringify(counter.args).length);
        expect(JSON.stringify(trace)).not.toContain(explanation.message);
      }
      await environment.killWeb();
      await lock.query('COMMIT');
      await environment.restart();
      client = authenticatedClient();
      expect(await execute()).toEqual(receipt);
      const recovered = await settled(focus.projectId);
      expect(recovered.status).toBe('idle');
      const delivered = recovered.entries.slice(before?.entries.length ?? 0);
      if (teachBack) {
        expect(delivered).toMatchObject([
          { author: 'learner', teachBack: { strategy: role, ...(mode === 'difesa' ? { choiceEntryId: before!.entries.at(-2)!.entryId } : {}) }, text },
          { author: 'tutor', teachBack: { role, entryId: receipt.refs.entryId, ...(role === 'critico' ? { move: explanation.kind, turnId: receipt.refs.turnId } : {}) }, text: feedback },
        ]);
      } else {
        if (before) expect(delivered).toEqual([expect.objectContaining({ author: 'tutor', activityLabel: 'Spiegazione con parole proprie' })]);
        expect(delivered.filter((entry) => entry.author === 'tutor')).toEqual([
          expect.objectContaining({ action: 'ask', text: 'Quale replica leggeresti?' }),
        ]);
      }
      expect(recovered.entries.some((entry) => entry.interrupted)).toBe(false);
      expect(requests.slice(first)).toHaveLength(1);
      await environment.restart();
      client = authenticatedClient();
      expect(await execute()).toEqual(receipt);
      expect((await client.getProject(focus.projectId)).conversation).toEqual(recovered);
      expect((await database.pool.query('SELECT entry_id, technique, experiment_id FROM study_guidance WHERE session_id=$1 AND entry_id IS DISTINCT FROM $2', [focus.sessionId, initial?.entries.at(-1)?.entryId ?? null])).rows)
        .toEqual(teachBack ? [] : [{ entry_id: delivered.at(-1)!.entryId, technique, experiment_id: null }]);
      const history = await client.getProjectEventHistory(focus.projectId, undefined, 100);
      const confirmations = history.events.filter((event) => event.seq > receipt.seq && event.type === 'conversation_updated' && event.data.status === 'idle');
      expect(confirmations).toHaveLength(1);
      expect(requests.slice(first)).toHaveLength(1);
    } finally {
      release.resolve();
      await lock.query('ROLLBACK');
      lock.release();
      await database.pool.end();
    }
  }, 120_000);

  it('reports a broken endpoint configuration without sending or automatically repeating', async () => {
    const focus = await study('Missing endpoint configuration');
    const first = requests.length;
    await environment.runCli(['credentials', 'disconnect-instance', '--id', endpointId]);
    try {
      const disclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'tutor')!;
      await client.acknowledgeProviderDisclosure({ role: 'tutor', disclosureId: disclosure.disclosureId });
      await client.sendTutorMessage(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1, text: 'Cominciamo' });
      const conversation = await settled(focus.projectId);
      expect(conversation.status).toBe('failed');
      expect(conversation.message).not.toContain('Il Tutor non è riuscito a rispondere');
      expect(conversation.message).toMatch(/configurazione|ricollega/);
      expect(requests.slice(first)).toHaveLength(0);
    } finally {
      await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${endpointUrl}\n`);
      const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
      endpointId = credentials.find((entry) => entry.kind === 'provider_endpoint')!.credentialId;
      await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: endpointId, apiKeyCredentialId: null, parameters: {} });
      const disclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'tutor')!;
      await client.acknowledgeProviderDisclosure({ role: 'tutor', disclosureId: disclosure.disclosureId });
    }
  }, 120_000);

  it('retains pedagogical interruptions after technical retention and erases their session copies on request', async () => {
    const focus = await study('Durable interruption');
    const release = Promise.withResolvers<void>();
    replies.push({ interrupt: true, gate: release.promise }, {});
    try {
      const receipt = await client.sendTutorMessage(focus.projectId, { commandId: newCommandId(), sessionId: focus.sessionId, expectedActivationVersion: 1, text: 'Conserva il parziale' });
      const stream = await fetch(`${environment.baseUrl}/api/projects/${focus.projectId}/events?after=${receipt.seq}&protocol=1`, { headers: { cookie }, signal: AbortSignal.timeout(30_000) });
      const reader = stream.body!.getReader();
      let text = '';
      try {
        while (!text.includes('La replica parziale')) text += new TextDecoder().decode((await reader.read()).value);
      } finally { await reader.cancel(); }
      release.resolve();
      const before = await settled(focus.projectId);
      expect(before.entries.some((entry) => entry.interrupted)).toBe(true);
      now = new Date(now.getTime() + 91 * 86_400_000);
      await environment.restart();
      cookie = '';
      client = authenticatedClient();
      await client.login({ identifier: 't05-recovery@example.test', password: 'a-t05-recovery-password' });
      // Worker startup already applies expiry; the operator command is safe to repeat.
      await environment.runCli(['retention', 'apply']);
      expect((await client.getProject(focus.projectId)).conversation).toEqual(before);
      const history = await client.getProjectEventHistory(focus.projectId, undefined, 100);
      expect(JSON.stringify(history)).toContain('La replica parziale');
      expect(history.events.some((event) => event.type === 'conversation_updated' && event.seq > receipt.seq)).toBe(true);
      await environment.runCli(['erase', '--session', focus.sessionId]);
      expect(JSON.stringify(await client.getProject(focus.projectId))).not.toContain('La replica parziale');
      expect(JSON.stringify(await client.getProjectEventHistory(focus.projectId, undefined, 100))).not.toContain('La replica parziale');
    } finally { release.resolve(); }
  }, 120_000);
});
