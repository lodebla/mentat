import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { ProjectSnapshot } from '../packages/contract/src/index';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import { unassignedSuggestion } from './fixtures/study';

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
let projectId = '';
let tutorCalls = 0;
const performanceId = crypto.randomUUID();
const requested = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();
const exerciseArgs = { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Check independently', presentation: { message: 'Prova a riconoscere la join.' } };
const item = { itemId: 'recovery-item', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe a sinistra?', options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 30, version: 1, status: 'draft' };
const provider = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
  request.on('end', () => {
    const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { type: string; text?: string }[] }[] };
    const name = input.tools.some((tool) => tool.function.name === 'exercise') ? 'exercise' : input.tools[0]!.function.name;
    // Every preparation (the explicit request and the pool of the unlocked node) gets its own item: a shared id would make all but the first fail as duplicates.
    const content = input.messages.findLast((message) => message.role === 'user')!.content;
    const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
      ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; draft?: object } : {};
    const args = name === 'propose_roadmap'
      ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Explain joins', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Write queries', conceptIds: ['joins'] }] }
      : name === 'exercise' ? exerciseArgs
        : name === 'submit_exercise_draft' ? { item: { ...item, itemId: preparation.itemId } }
          : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
            : { decision: 'keep', rationale: 'Solver agrees', unresolvedSubstantialIssue: false, item: preparation.draft };
    const send = () => {
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    };
    if (name === 'exercise') { tutorCalls++; requested.resolve(); void release.promise.then(send); }
    else send();
  });
});
function connect() {
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init) => {
    const headers = new Headers(init?.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    cookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? cookie;
    return response;
  } });
}
async function settled(ready: (snapshot: ProjectSnapshot) => boolean) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const snapshot = await client.getProject(projectId);
    if (ready(snapshot)) return snapshot;
    await delay(100);
  }
  throw new Error(`Project state did not settle. ${JSON.stringify((await client.getProject(projectId)).exercisePreparations?.map((p) => [p.level, p.status, p.failure]))}`);
}
beforeAll(async () => {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
  environment = await createTestEnvironment({ startWeb: true, startWorker: true });
  connect();
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'exercise-recovery@example.test', password: 'a-long-recovery-password', birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find((entry) => entry.kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['tutor', 'tutor']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  const creation = await client.createProject({ commandId: newCommandId(), topic: 'Exercise recovery', goal: { expectedKnowledge: 'Joins', expectedCapabilities: 'Write queries' } });
  projectId = creation.projectId;
  await settled((snapshot) => snapshot.status === 'ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Write queries' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await settled((snapshot) => snapshot.roadmap?.status === 'proposed' || snapshot.roadmap?.status === 'failed');
  expect(proposed.roadmap, JSON.stringify(proposed.roadmap)).toMatchObject({ status: 'proposed' });
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  const prepared = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
  await settled((snapshot) => snapshot.exercisePreparations?.find((entry) => entry.workId === prepared.workId)?.status === 'admitted');
}, 180_000);
afterAll(async () => {
  release.resolve();
  await environment?.close();
  if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
}, 60_000);
it('recovers a durable exercise action once without replaying the provider or administering another item', async () => {
  const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  const command = { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: 1 };
  const database = createDatabase(environment.databaseUrl);
  const lock = await database.pool.connect();
  try {
    const receipt = await client.startTutor(projectId, command);
    await requested.promise;
    expect(await client.retryTutor(projectId, { ...command, commandId: newCommandId() })).toEqual(receipt);
    await lock.query('BEGIN');
    await lock.query('SELECT 1 FROM projects WHERE id=$1 FOR UPDATE', [projectId]);
    release.resolve();
    await expect.poll(async () => (await database.pool.query('SELECT raw_output FROM provider_attempts WHERE tutor_turn_id=$1', [receipt.workId])).rows[0]?.raw_output)
      .toEqual({ action: 'exercise', args: exerciseArgs, studySuggestion: unassignedSuggestion, libraryGrants: [] });
    await environment.killWeb();
    await lock.query('COMMIT');
    await environment.restart();
    connect();
    expect(await client.startTutor(projectId, command)).toEqual(receipt);
    const recovered = await settled((snapshot) => snapshot.conversation?.status !== 'responding');
    expect(recovered.conversation?.entries).toEqual([expect.objectContaining({ action: 'exercise', text: exerciseArgs.presentation.message })]);
    expect(recovered.exercises).toHaveLength(1);
    const exerciseId = recovered.exercises![0]!.exerciseId;
    expect(tutorCalls).toBe(1);
    await environment.restart();
    connect();
    expect(await client.startTutor(projectId, command)).toEqual(receipt);
    expect((await client.getProject(projectId)).exercises?.map((entry) => entry.exerciseId)).toEqual([exerciseId]);
    expect((await database.pool.query('SELECT entry_id FROM study_guidance WHERE session_id=$1', [command.sessionId])).rows).toEqual([]);
    expect(tutorCalls).toBe(1);
    // The public SDK validates every history event against EventHistoryPageSchema, including UUIDv7 causation.
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    expect(history.events.filter((event) => event.type === 'exercise_administered')).toEqual([expect.objectContaining({ causedBy: command.commandId, refs: { exerciseId } })]);
    await environment.runCli(['erase', '--session', command.sessionId]);
    expect((await database.pool.query('SELECT id FROM provider_attempts WHERE tutor_turn_id=$1', [receipt.workId])).rows).toEqual([]);
    await expect(client.getExercise(projectId, exerciseId)).rejects.toMatchObject({ status: 404 });
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
    await database.pool.end();
  }
}, 240_000);
