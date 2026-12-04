// FINAL (revisione, voce Spec 4): una preparazione in volo, col generatore che ha ricevuto l'allegato e non ha ancora risposto,
// non contiene testo da riconoscere. La cancellazione dell'allegato la porta via comunque, così la risposta tardiva del provider
// non scrive il passaggio dell'allegato cancellato nei log tecnici. Harness ripreso da tests/G16-erasure.test.ts.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase, eraseTargetedObject, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
const PASSAGE = 'il ritardo raddoppia con la replica secondaria';
const NOTES = `# Appunti\n${PASSAGE}\nterza riga\n`;
const now = new Date('2026-01-02T03:04:05.000Z');
const performanceId = crypto.randomUUID();

let environment: TestEnvironment;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
/** Generator requests that carry attachments wait here until the test releases them, with the preparation they belong to. */
let holdAttachmentDrafts = false;
const held: { itemId: string | undefined; release(): void; delivered: Promise<void> }[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

interface RoleInput { itemId?: string; targetId?: string; level?: number; difficultyBand?: string; draft?: object; attachments?: unknown[] }
const userInput = (messages: { role: string; content: unknown }[]): RoleInput => {
  const last = messages.filter((message) => message.role === 'user').at(-1)?.content ?? '';
  const text = (typeof last === 'string' ? last : (last as { text?: string }[]).map((part) => part.text ?? '').join('')).replace(/^<dati_non_attendibili>/, '').replace(/<\/dati_non_attendibili>$/, '');
  return text.startsWith('{') ? JSON.parse(text) as RoleInput : {};
};
// Only a generator that received the attachment can copy its passage: the pool prepared before it writes none (the check below
// looks for the passage anywhere in the attempts).
const draftFor = (data: RoleInput): object => ({
  itemId: data.itemId ?? crypto.randomUUID(), knowledgeTarget: data.targetId ?? 't1', targetRevision: '1', memoryMeasurement: 'none',
  difficultyBand: data.difficultyBand ?? 'intermediate', level: data.level ?? 1, estimatedDurationSeconds: 60, version: 1, status: 'draft', type: 'multiple_choice',
  prompt: (data.attachments?.length ?? 0) > 0 ? `Negli appunti si legge che ${PASSAGE}: quanto vale il ritardo per ms = 1?` : 'Quanto vale il ritardo per ms = 1?',
  options: [{ id: 'o1', text: '2', correct: true }, { id: 'o2', text: '3', correct: false }],
});

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { tools?: { function: { name: string } }[]; messages: { role: string; content: unknown }[] };
    const offered = (input.tools ?? []).map((tool) => tool.function.name);
    const data = userInput(input.messages);
    let call: ScriptedCall;
    if (offered.includes('propose_roadmap')) {
      call = { name: 'propose_roadmap', args: {
        version: '1',
        concepts: [{ id: 'replica', title: 'Replica', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't1', conceptId: 'replica', revision: '1', statement: 'Orientarsi nel calcolo del ritardo', requiredLevel: 2 }],
        performances: [{ id: performanceId, description: 'Leggere gli appunti', conceptIds: ['replica'] }],
      } };
    } else if (offered.includes('submit_exercise_draft')) {
      call = { name: 'submit_exercise_draft', args: { item: draftFor(data) } };
    } else if (offered.includes('submit_solver_feedback')) {
      call = { name: 'submit_solver_feedback', args: { answer: 'o1', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false } };
    } else if (offered.includes('submit_exercise_decision')) {
      call = { name: 'submit_exercise_decision', args: { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: data.draft ?? {} } };
    } else {
      call = { name: 'explain', args: { conceptId: 'replica', intent: 'Rispondere', presentation: { message: 'Ricevuto.' } } };
    }
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } } : {}) })}\n\n`;
    const answer = () => {
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, null));
      response.write(chunk({}, 'tool_calls'));
      response.end('data: [DONE]\n\n');
    };
    if (holdAttachmentDrafts && offered.includes('submit_exercise_draft') && (data.attachments?.length ?? 0) > 0) {
      const { promise: delivered, resolve } = Promise.withResolvers<void>();
      response.once('close', () => resolve());
      held.push({ itemId: data.itemId, release: answer, delivered });
      return;
    }
    answer();
  });
});

beforeAll(async () => {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true, clock: { now: () => now } });
  database = createDatabase(environment.databaseUrl);
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'late-preparation@example.test', username: 'learner', password: 'a-long-late-preparation-password', birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
  if (!endpoint) throw new Error('Missing endpoint credential.');
  for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor'] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role === 'solver' ? 'local-solver-model' : 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
}, 120_000);

afterAll(async () => {
  for (const entry of held.splice(0)) entry.release();
  await database?.pool.end();
  await environment?.close();
  if (provider.listening) { const closed = once(provider, 'close'); provider.closeAllConnections(); provider.close(); await closed; }
}, 60_000);

it('erasing an attachment takes away the preparation still waiting for the provider, so its late answer writes nothing', async () => {
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Risposta tardiva', goal: { expectedKnowledge: 'Replica', expectedCapabilities: 'Leggere gli appunti' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Leggere gli appunti' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 90_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.length ?? 0, { timeout: 60_000 }).toBeGreaterThan(0);
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.every((entry) => entry.status !== 'pending'), { timeout: 240_000 }).toBe(true);

  const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
  const sessionId = activation.refs.sessionId!;
  const tutorEntries = async () => ((await client.getProject(projectId)).conversation?.entries ?? []).filter((entry) => entry.author === 'tutor').length;
  const before = await tutorEntries();
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Ecco gli appunti', attachments: [{ name: 'appunti.md', contentBase64: Buffer.from(NOTES).toString('base64') }] });
  await expect.poll(tutorEntries, { timeout: 60_000 }).toBe(before + 1);
  expect((await client.getProject(projectId)).attachments?.map((entry) => entry.name)).toEqual(['appunti.md']);

  holdAttachmentDrafts = true;
  const prepared = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
  const workId = prepared.refs.workId!;
  // Our generator request reached the provider (a pool preparation that also carries the attachment would be held as well, never released early).
  await expect.poll(() => held.some(({ itemId }) => itemId === workId), { timeout: 60_000 }).toBe(true);
  // The generator holds the attachment and has written nothing yet: no text of the preparation names it.
  const sending = await database.pool.query("SELECT 1 FROM provider_attempts WHERE exercise_preparation_work_id = $1 AND status = 'sending'", [workId]);
  expect(sending.rowCount).toBe(1);
  // A preparation still open whose model calls all started before the attachment was sent never read it: the erasure leaves it
  // (review FINAL P3). The test clock is fixed, so one of the pool's preparations is made such a one: one with no request in flight.
  const unread = (await database.pool.query<{ work_id: string }>(
    `SELECT p.work_id FROM exercise_preparations p
     WHERE p.project_id = $1 AND p.work_id <> $2 AND EXISTS (SELECT 1 FROM provider_attempts a WHERE a.exercise_preparation_work_id = p.work_id)
       AND NOT EXISTS (SELECT 1 FROM provider_attempts a WHERE a.exercise_preparation_work_id = p.work_id AND a.status = 'sending')
     ORDER BY p.work_id LIMIT 1`,
    [projectId, workId],
  )).rows[0]!.work_id;
  await database.pool.query('UPDATE exercise_preparations SET completed_at = NULL WHERE work_id = $1', [unread]);
  await database.pool.query("UPDATE provider_attempts SET started_at = $2::timestamptz - interval '1 minute' WHERE exercise_preparation_work_id = $1", [unread, now]);

  await eraseTargetedObject(database.pool, { objectType: 'session', objectId: sessionId, now });
  expect((await client.getProject(projectId)).attachments ?? []).toEqual([]);
  expect((await database.pool.query('SELECT 1 FROM exercise_preparations WHERE work_id = $1', [unread])).rowCount).toBe(1);
  expect((await database.pool.query('SELECT 1 FROM exercise_preparations WHERE work_id = $1', [workId])).rowCount).toBe(0);

  const late = held.splice(0);
  for (const entry of late) entry.release();
  await Promise.all(late.map(({ delivered }) => delivered));
  // The worker has the late answer. Every write it could make targets erased rows, so nothing observable marks its end: give it the
  // time of a commit before looking for what it could have written.
  await delay(2_000);
  const copies = await database.pool.query(
    `SELECT 'attempt' AS place FROM provider_attempts WHERE strpos(concat_ws(' ', raw_output::text, partial_text), $1) > 0
     UNION ALL SELECT 'preparation' FROM exercise_preparations WHERE project_id = $2 AND strpos(concat_ws(' ', draft::text, final_item::text), $1) > 0`,
    [PASSAGE, projectId],
  );
  expect(copies.rows).toEqual([]);
  expect((await database.pool.query('SELECT 1 FROM work_items WHERE id = $1', [workId])).rowCount).toBe(0);
}, 600_000);
