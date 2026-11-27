// FIXE20: the worker reads project snapshots without starting the web runtime in its own process (no second Tutor-turn listener),
// and a test-out whose pending question ends without an item records «Spiegami di nuovo questo» as a fact before the next trial.
// Public API with Postgres, web, worker and a controlled provider; the listeners are read from Postgres's own activity view.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExerciseView, ProjectEvent } from '../packages/contract/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const performanceId = crypto.randomUUID();
let environment: TestEnvironment;
let database: DatabaseConnection;
let server: Server;
let client: MentatClient;
let cookie = '';
let generated = 0;
// The L3 drafts of ta are held until the test releases them, then answered with an item of the wrong level (the preparation fails).
let holdingL3 = true;
const heldL3: (() => void)[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const itemFor = (targetId: string, level: number, sequence: number) => level === 3
  ? { itemId: `fixe20-${targetId}-l3-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 3,
      type: 'open_short', prompt: `Spiega il caso ${sequence}.`, referenceAnswer: 'Conserva le righe della tabella sinistra.',
      evaluation: { criteria: [{ id: 'c1', text: 'Conserva le righe di sinistra' }, { id: 'c2', text: 'Gestisce le righe senza corrispondenza' }] },
      estimatedDurationSeconds: 90, version: 1, status: 'draft' }
  : level === 2
    ? { itemId: `fixe20-${targetId}-l2-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
        level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
        ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft' }
    : { itemId: `fixe20-${targetId}-l1-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
        level: 1, type: 'multiple_choice', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
        options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 30, version: 1, status: 'draft' };

async function allEvents(projectId: string): Promise<ProjectEvent[]> {
  const events: ProjectEvent[] = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(projectId, before, 100);
    events.push(...page.events);
    if (page.nextBefore === null) return events;
    before = page.nextBefore;
  }
}

async function answer(projectId: string, exerciseId: string, correct: boolean): Promise<string> {
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: correct ? 'LEFT JOIN' : 'INNER JOIN' }] } } });
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
  return (await client.getExercise(projectId, exerciseId) as Extract<ExerciseView, { phase: 'evaluated' }>).evidence.outcome;
}

describe('FIXE20: worker snapshots and the offer after a question that ends without an item', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { body += chunk; });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        const name = input.tools[0]!.function.name;
        const content = input.messages.findLast((message) => message.role === 'user')?.content;
        const text = typeof content === 'string' ? content : content?.map((part) => part.text ?? '').join('') ?? '';
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision' ? JSON.parse(text) as { targetId?: string; level?: number; draft?: object } : {};
        const reply = (output: unknown) => {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
          response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
          response.end('data: [DONE]\n\n');
        };
        if (name === 'submit_exercise_draft' && preparation.targetId === 'ta' && preparation.level === 3) {
          const wrongLevel = () => reply({ item: { ...itemFor('ta', 2, ++generated), level: 2 } });
          if (holdingL3) heldL3.push(wrongLevel);
          else wrongLevel();
          return;
        }
        reply(name === 'propose_roadmap'
          ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
              targets: [
                { id: 'ta', conceptId: 'joins', revision: '1', statement: 'Applicare una join', requiredLevel: 3 },
                { id: 'tb', conceptId: 'joins', revision: '1', statement: 'Riconoscere una LEFT JOIN', requiredLevel: 2 },
              ],
              performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
          : name === 'submit_exercise_draft' ? { item: itemFor(preparation.targetId!, preparation.level!, ++generated) }
          : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
          : { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft });
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Provider not listening');

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixe20@example.test', password: 'a-long-fixe20-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    holdingL3 = false;
    for (const release of heldL3.splice(0)) release();
    await database?.pool.end();
    await environment?.close();
    if (server?.listening) { server.closeAllConnections(); const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('the worker reads snapshots without a web runtime of its own, and a question ending without an item records the offer before the next trial', async () => {
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Offerta dopo una preparazione senza item', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    // Every pool preparation completes in the worker, which reads the project snapshot to publish it; only ta at L3 is held.
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return preparations.some((entry) => entry.targetId === 'tb' && entry.level === 2 && entry.status === 'admitted')
        && preparations.every((entry) => entry.status !== 'pending' || (entry.targetId === 'ta' && entry.level === 3));
    }, { timeout: 120_000 }).toBe(true);

    // Only the web process listens for Tutor turns: the worker did not start a web runtime to read the snapshot. pg_stat_activity shows
    // a connection's last command only: the runtime's listener ends with one of its `LISTEN mentat_…` (the account stream after F22).
    const listeners = await database.pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND query LIKE 'LISTEN mentat\\_%'",
    );
    expect(listeners.rows[0]!.count).toBe(1);

    // Two direct L2 checks of tb chosen by the code, both not passed.
    for (let index = 0; index < 2; index++) {
      const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'tb', level: 2 });
      expect(await answer(projectId, receipt.refs.exerciseId!, false)).toBe('fail');
    }

    // The test-out asks ta first, at its requiredLevel 3: the question waits for the held pool preparation.
    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'joins' });
    expect((await client.getProject(projectId)).testOut).toMatchObject({ status: 'running', preparing: true, explainAgain: null });
    await expect.poll(() => heldL3.length, { timeout: 60_000 }).toBeGreaterThan(0);
    holdingL3 = false;
    for (const release of heldL3.splice(0)) release();

    // The preparation ends without an item: ta gets no outcome, and the offer for tb is a fact before its third trial.
    await expect.poll(async () => (await allEvents(projectId)).some((event) => event.type === 'test_out_explain_again_offered'), { timeout: 120_000 }).toBe(true);
    const offerFact = (await allEvents(projectId)).find((event) => event.type === 'test_out_explain_again_offered')!;
    expect(offerFact.data).toMatchObject({ status: 'running', preparing: false, explainAgain: { label: 'Spiegami di nuovo questo', targetId: 'tb', targetRevision: '1', level: 2 } });
    const offered = await client.getProject(projectId);
    expect(offered.testOut).toMatchObject({ status: 'running', explainAgain: { targetId: 'tb' } });
    expect(offered.testOut!.targets).toEqual([
      expect.objectContaining({ targetId: 'ta', exerciseId: null, outcome: null }),
      expect.objectContaining({ targetId: 'tb', exerciseId: null, outcome: null }),
    ]);

    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'joins', next: true });
    await expect.poll(async () => Boolean((await client.getProject(projectId)).testOut?.currentExerciseId), { timeout: 60_000 }).toBe(true);
    const third = await client.getExercise(projectId, (await client.getProject(projectId)).testOut!.currentExerciseId!);
    expect(third).toMatchObject({ targetId: 'tb', phase: 'awaiting_answer', sessionId: null, item: { level: 2 } });
    const administered = (await allEvents(projectId)).find((event) => event.type === 'exercise_administered' && event.refs.exerciseId === third.exerciseId)!;
    expect(offerFact.seq).toBeLessThan(administered.seq);
  }, 600_000);
});
