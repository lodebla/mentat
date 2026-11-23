// FIXI05: (1) an opening on the learner's request counts for the items on which the learner made errors after a first attempt that was a pass at a lower level, which is the only
// evidence the grant cites; (2) the diagnostics answer with the three public thresholds even if the configuration file carries other fields in `poolSignals`.
// Harness copied from tests/I05-diagnostics.test.ts, with the second node depending on the first.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();
const tutorScript: object[] = [];

let database: DatabaseConnection;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const poolItem = {
  itemId: 'e15-item', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
};

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(100);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

// A project with two independent nodes, a ready pool item on «joins», an active session on «joins» and one administered exercise.
async function administered(topic: string): Promise<{ id: string; sessionId: string; exerciseId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join e subquery', expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
  const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  const sessionId = activation.refs.sessionId!;
  tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
  await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
  const view = await eventually(() => client.getProject(id), (snapshot) => (snapshot.exercises?.length ?? 0) > 0, 'Exercise missing.');
  return { id, sessionId, exerciseId: view.exercises![0]!.exerciseId };
}

describe('FIXI05: openings after later errors, and the three public thresholds only', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        let name = input.tools[0]!.function.name;
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; draft?: object } : {};
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1',
          concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: ['joins'] }],
          targets: [
            { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
            { id: 't2', conceptId: 'subquery', revision: '1', statement: 'Spiegare una subquery', requiredLevel: 2 },
          ],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery'] }],
        };
        else if (input.model === 'tutor') {
          const next = tutorScript.shift() ?? { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } } };
          name = (next as { name: string }).name;
          output = (next as { args: object }).args;
        }
        else if (name === 'submit_exercise_draft') output = { item: { ...poolItem, itemId: preparation.itemId } };
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
        response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
        response.end('data: [DONE]\n\n');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Provider not listening');

    // The configuration may carry more than the three thresholds: the diagnostics must still answer with exactly the three.
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, limits: { poolSignals: { minEvidence: 3, minGapPoints: 50, minRequestedOpenings: 2, note: 'campo non pubblico' } } });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixi05@example.test', password: 'a-long-fixi05-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    // The manual retirement is a tester action (E14): the owner turns the tester view on, as in E14-acceptance.
    // I05 change (decisions/I05.md): the account is the one bootstrapped above; the original looked for «e18@example.test», copied from the E18 harness.
    const self = (await client.listAccounts()).find((account) => account.email === 'fixi05@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  async function evaluatedPass(topic: string) {
    const administeredExercise = await administered(topic);
    const { id, exerciseId } = administeredExercise;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    const evaluated = await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    if (evaluated.phase !== 'evaluated') throw new Error('not evaluated');
    expect(evaluated.evidence.outcome).toBe('pass');
    return { ...administeredExercise, evidenceId: evaluated.evidence.evidenceId, itemId: evaluated.item!.itemId };
  }

  it('answers with the three public thresholds only, even if the configuration carries another field', async () => {
    const project = await client.createProject({ commandId: newCommandId(), topic: 'Soglie', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await eventually(() => client.getProject(project.projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
    const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${project.projectId}/tester/pool-diagnostics`);
    expect(response.status).toBe(200);
    expect((await response.json() as { thresholds: object }).thresholds).toEqual({ calibrated: false, minEvidence: 3, minGapPoints: 50, minRequestedOpenings: 2 });
    // The SDK checks the contract, which admits no other field.
    expect((await client.getTesterPoolDiagnostics(project.projectId)).thresholds).toEqual({ calibrated: false, minEvidence: 3, minGapPoints: 50, minRequestedOpenings: 2 });
  }, 120_000);

  it('counts an opening on request for the items of the errors that preceded it, though the grant cites a first attempt that was a pass', async () => {
    const first = await evaluatedPass('Aperture dopo un errore');
    const { id } = first;
    // A second administration of the same target, at the same level, answered wrongly (the selection takes another item of the pool): the learner then asks to open the node that depends on it.
    await eventually(
      async () => (await database.pool.query("SELECT count(*)::int AS n FROM tutor_turns WHERE project_id = $1 AND status IN ('accepted', 'running')", [id])).rows[0].n as number,
      (open) => open === 0, 'The tutor turn did not finish.');
    await client.administerExercise(id, { commandId: newCommandId(), targetId: 't1', level: 1 });
    const second = await eventually(() => client.getProject(id), (snapshot) => (snapshot.exercises ?? []).some((entry) => entry.exerciseId !== first.exerciseId), 'The second exercise was not administered.');
    const secondId = second.exercises!.find((entry) => entry.exerciseId !== first.exerciseId)!.exerciseId;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: secondId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o2'] } } });
    await eventually(() => client.getExercise(id, secondId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: secondId, choice: 'easy' });
    const evaluated = await eventually(() => client.getExercise(id, secondId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    if (evaluated.phase !== 'evaluated') throw new Error('not evaluated');
    expect(evaluated.evidence.outcome).toBe('fail');
    const failedItemId = evaluated.item!.itemId;
    expect(failedItemId).not.toBe(first.itemId);

    const before = await client.getProject(id);
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: before.focus.activationVersion, nodeId: 'subquery', access: 'learner_request' });
    const grants = await eventually(
      async () => (await database.pool.query<{ fact: { reason: string; support: { attemptedEvidenceIds: string[] } } }>("SELECT fact FROM learning_concessions WHERE project_id = $1 AND fact_type = 'RelaxedUnlock'", [id])).rows,
      (rows) => rows.length > 0, 'The opening was not recorded.');
    // The producer's premise: the grant cites the first valid attempt of the target, the pass, and not the error.
    expect(grants.map((row) => row.fact.reason)).toEqual(['learner_request']);
    expect(grants[0]!.fact.support.attemptedEvidenceIds).toEqual([first.evidenceId]);

    // The raw answer: the configuration of this file carries a field that the SDK refuses (the other test), and what is read here is the count.
    const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/tester/pool-diagnostics`);
    expect(response.status).toBe(200);
    const read = await response.json() as { items: { itemId: string; signal?: { requestedOpenings: { count: number; status: string } } }[] };
    expect(read.items.find((item) => item.itemId === failedItemId)?.signal?.requestedOpenings).toEqual({ count: 1, status: 'below_threshold' });
    // The item that was passed is not the one the learner failed: the opening followed no error on it.
    expect(read.items.find((item) => item.itemId === first.itemId)?.signal?.requestedOpenings).toEqual({ count: 0, status: 'below_threshold' });
  }, 600_000);
});
