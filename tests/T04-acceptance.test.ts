// Acceptance tests written by the orchestrator BEFORE the implementation of T04.
// Public API only (commands, project snapshot, project event stream) with a controlled provider.
// The implementer may change them, but every change is compared against the saved original and must be justified.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

// One provider answer: a single tool call whose arguments are sent in two parts, with an optional pause in between.
type Answer = { name: string; args: object; splitAfter: string; gate?: { sent: () => void; release: Promise<void> } };
const askArgs = { conceptId: 'node-a', intent: 'Check understanding', presentation: { message: 'Che cosa succede se la replica resta indietro?' }, response: { kind: 'free_text' } };

let environment: TestEnvironment;
let client: MentatClient;
let baseUrl = '';
let cookie = '';
const answers: Answer[] = [];

const provider = createServer((request, response) => {
  request.resume();
  request.on('end', () => {
    const answer = answers.shift() ?? { name: 'ask', args: askArgs, splitAfter: 'succede' };
    const args = JSON.stringify(answer.args);
    const split = args.indexOf(answer.splitAfter) + answer.splitAfter.length;
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } } : {}) })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-0', type: 'function', function: { name: answer.name, arguments: args.slice(0, split) } }] }, null));
    answer.gate?.sent();
    void (answer.gate?.release ?? Promise.resolve()).then(() => {
      response.write(chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(split) } }] }, null));
      response.write(chunk({}, 'tool_calls'));
      response.end('data: [DONE]\n\n');
    });
  });
});

// Reads the project event stream from `after` until `done(transcript)` is true, then returns everything received.
async function readStream(projectId: string, after: number, done: (transcript: string) => boolean): Promise<string> {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`, { headers: { cookie }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]) });
  if (!response.ok || !response.body) throw new Error(`Could not open event stream: ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  try {
    while (!done(transcript)) {
      const next = await reader.read();
      if (next.done) throw new Error(`Event stream closed: ${transcript}`);
      transcript += decoder.decode(next.value, { stream: true });
    }
    return transcript;
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
}

async function startStudy(topic: string): Promise<{ projectId: string; sessionId: string }> {
  const creation = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Understand replicas', expectedCapabilities: 'Reason about lag' } });
  await readStream(creation.projectId, creation.seq, (transcript) => transcript.includes('event: project_created'));
  const activation = await client.activateSession(creation.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId: creation.projectId, sessionId: activation.refs.sessionId! };
}

describe('T04 acceptance: provisional tutor text', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    baseUrl = environment.baseUrl ?? '';
    const code = await createBootstrapCode(environment);
    const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, email: 't04@example.test', password: 'a-t04-acceptance-password', birthYear: 1990 }) });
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

  it('withdraws provisional text when the action is rejected and never confirms it', async () => {
    const { projectId, sessionId } = await startStudy('Retracted text');
    const sent = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    // The first answer streams a visible message but ends with arguments the rules reject (two unknown extra fields
    // and no `intent`); the second is a valid question.
    answers.push(
      { name: 'explain', args: { conceptId: 'node-a', presentation: { message: 'Testo provvisorio che sarà ritirato.' }, unexpected: true, another: 1 }, splitAfter: 'provvisorio', gate: { sent: sent.resolve, release: release.promise } },
      { name: 'ask', args: askArgs, splitAfter: 'succede' },
    );
    try {
      const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Cominciamo' });
      await sent.promise;
      // While the model is still writing, a client that connects now receives the text accumulated so far.
      const during = await readStream(projectId, receipt.seq, (transcript) => transcript.includes('Testo provvisorio'));
      expect(during).not.toContain('"author":"tutor"');
      const whole = readStream(projectId, receipt.seq, (transcript) => transcript.includes('event: conversation_updated'));
      release.resolve();
      const transcript = await whole;
      // The rejected text is explicitly withdrawn before the confirmed message arrives.
      expect(transcript).toContain('tutor_retracted');
      expect(transcript.indexOf('tutor_retracted')).toBeLessThan(transcript.indexOf('event: conversation_updated'));
    } finally { release.resolve(); }

    const entries = (await client.getProject(projectId)).conversation?.entries ?? [];
    expect(entries.filter((entry) => entry.author === 'tutor').map((entry) => [entry.action, entry.text])).toEqual([['ask', askArgs.presentation.message]]);
    expect(JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100))).not.toContain('Testo provvisorio');
  }, 120_000);

  it('finishes the turn on the server even if the learner disconnects while the tutor is writing', async () => {
    const { projectId, sessionId } = await startStudy('Closed tab');
    const sent = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    answers.push({ name: 'ask', args: askArgs, splitAfter: 'succede', gate: { sent: sent.resolve, release: release.promise } });
    try {
      const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Cominciamo' });
      await sent.promise;
      // The learner sees the beginning, then closes the tab: readStream aborts its connection on return.
      await readStream(projectId, receipt.seq, (transcript) => transcript.includes('Che cosa succede'));
      release.resolve();
      // Nobody is connected any more. The confirmed message still appears.
      const deadline = Date.now() + 30_000;
      let last: { author: string; text: string } | undefined;
      while (Date.now() < deadline && last?.author !== 'tutor') {
        await delay(200);
        last = (await client.getProject(projectId)).conversation?.entries.at(-1);
      }
      expect(last).toEqual(expect.objectContaining({ author: 'tutor', action: 'ask', text: askArgs.presentation.message }));

      // Reconnecting from the point the learner left delivers the confirmed message once, with no leftover provisional text.
      const replay = await readStream(projectId, receipt.seq, (transcript) => transcript.includes('event: conversation_updated'));
      expect(replay.split('event: conversation_updated').length - 1).toBe(1);
    } finally { release.resolve(); }
  }, 120_000);
});
