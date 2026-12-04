// I14: facts waiting below the threshold never stop the Quality export. With a read window of 2 facts per kind and a threshold of 2
// learners, a first learner fills more than the window with «Riformula» choices; a second learner's choice, newer than all of them, must
// still be read and leave with them in a report of 2 learners. Real web, worker and Postgres; the Quality tables are only read.
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo, Server } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const TUTOR_MODEL = 'i14-backlog-model';
const WINDOW = 2;
let environment: TestEnvironment;
let database: DatabaseConnection;
const reached: string[] = [];

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { model: string; tools?: { function: { name: string } }[] };
    if (input.model !== TUTOR_MODEL || !(input.tools ?? []).some((tool) => tool.function.name === 'explain')) {
      response.writeHead(400).end('Unexpected model or tool set.');
      return;
    }
    const call = { name: 'explain', arguments: JSON.stringify({ conceptId: 'node-a', intent: 'Spiegare il procedimento', presentation: { message: 'Ecco come si procede.' } }) };
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'i14-backlog', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } : {}) })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-0', type: 'function', function: call }] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

const collector = createServer((request, response) => {
  const parts: Buffer[] = [];
  request.on('data', (part: Buffer) => { parts.push(part); });
  request.on('end', () => {
    const body = Buffer.concat(parts).toString('utf8');
    if (body.includes('"level":"quality"')) reached.push(body);
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
});

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

function learnerClient(): MentatClient {
  let cookie = '';
  return new MentatClient({
    baseUrl: environment.baseUrl!,
    fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (cookie) headers.set('cookie', cookie);
      const response = await fetch(input, { ...init, headers });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
      return response;
    },
  });
}

/** A project studied up to a «Riformula» choice on the Tutor's explanation: one Quality fact of its learner. */
async function rephraseIn(client: MentatClient, topic: string): Promise<string> {
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Procedere', expectedCapabilities: 'Spiegare' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
  const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' })).refs.sessionId!;
  const tutorEntries = async () => (await client.getProject(projectId)).conversation?.entries.filter((entry) => entry.author === 'tutor') ?? [];
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Spiegami il procedimento.' });
  await expect.poll(async () => (await tutorEntries()).length, { timeout: 90_000 }).toBeGreaterThan(0);
  const [entry] = await tutorEntries();
  await client.rephraseTutorEntry(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, entryId: entry!.entryId, choice: 'example' });
  return projectId;
}

const states = async (projectId: string) => (await database.pool.query<{ state: string }>(
  'SELECT state FROM quality_telemetry_sources WHERE project_id = $1', [projectId])).rows.map((row) => row.state);

describe('I14 Quality backlog below the threshold', () => {
  let first: MentatClient;
  let second: MentatClient;

  beforeAll(async () => {
    const providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
    environment = await createTestEnvironment({
      startWeb: true, startWorker: true, telemetryDestination: `http://127.0.0.1:${await listen(collector)}`,
      limits: { qualityTelemetryIntervalSeconds: 1, qualityMinimumLearners: 2, qualityReadBatch: WINDOW },
    });
    database = createDatabase(environment.databaseUrl, 2);
    first = learnerClient();
    await first.bootstrap({ code: await createBootstrapCode(environment), email: 'i14-backlog@example.test', password: 'a-long-i14-backlog-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    await first.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: TUTOR_MODEL,
      endpointCredentialId: credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {} });
    await first.createAccount({ email: 'i14-backlog-second@example.test', password: 'a-long-i14-backlog-second', birthYear: 1991 });
    second = learnerClient();
    await second.login({ identifier: 'i14-backlog-second@example.test', password: 'a-long-i14-backlog-second' });
    for (const client of [first, second]) {
      for (const disclosure of await client.getProviderDisclosures()) {
        await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
      }
    }
    await first.saveTelemetryPreferences({ account: { quality: true, content: false }, instance: { diagnostics: false, quality: true, content: false } });
    await second.saveTelemetryPreferences({ account: { quality: true, content: false } });
  }, 120_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    for (const server of [provider, collector]) {
      if (!server.listening) continue;
      const closed = once(server, 'close');
      server.closeAllConnections();
      server.close();
      await closed;
    }
  }, 60_000);

  it('reads the facts of a new learner even behind more waiting facts than the window', async () => {
    const waiting: string[] = [];
    for (let index = 0; index <= WINDOW; index++) waiting.push(await rephraseIn(first, `Attesa ${index}`));
    // One learner alone never reaches the threshold: nothing leaves, whatever the worker has read.
    await expect.poll(async () => (await Promise.all(waiting.map(states))).filter((rows) => rows.length > 0).length, { timeout: 90_000 }).toBeGreaterThan(0);
    expect(reached).toEqual([]);

    const newer = await rephraseIn(second, 'Nuovo learner');
    await expect.poll(() => states(newer), { timeout: 60_000 }).toEqual(['reported']);
    const records = reached.flatMap((body) => (JSON.parse(body) as { records: { kind: string; choice?: string; n?: number; learners?: number }[] }).records);
    expect(records).toContainEqual(expect.objectContaining({ kind: 'rephrase_choices', choice: 'example', learners: 2 }));
    expect(records.every((record) => (record.learners ?? 2) >= 2)).toBe(true);
  }, 300_000);
});
