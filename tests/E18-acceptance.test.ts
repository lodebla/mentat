// Acceptance tests written by the orchestrator BEFORE the implementation of E18.
// The implementer may change it, but every change is compared against the saved original and must be justified
// under «Modifiche ai test di acceptance» in decisions/E18.md. The behaviour asserted below must not change;
// fixtures, names and output shapes may be adapted (the orchestrator could not run this file).
// Harness copied from tests/E16-acceptance.test.ts (contest_evaluation of E16, retire_exercise_item of E14).
// Unknown at writing time, to be adapted: how the stop is published (here: one history event whose type matches
// /chain|target_review/ naming target, both items and the reasons) and how the snapshot marks it (here: the text
// «target da rivedere» or a `targetReview` field somewhere in the snapshot).
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();
const tutorScript: object[] = [];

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

/** Every event of the public history: one page holds at most 100 (the original called `getProjectEventHistory(id, undefined, 500)`). */
async function allEvents(id: string) {
  const events = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(id, before, 100);
    events.push(...page.events);
    if (page.nextBefore === null) return events;
    before = page.nextBefore;
  }
}

describe('E18 acceptance: two contests in one lineage stop automatic replacement and send the target to review', () => {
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
          concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] }],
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

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e18@example.test', password: 'a-long-e18-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    // The manual retirement is a tester action (E14): the owner turns the tester view on, as in E14-acceptance.
    const self = (await client.listAccounts()).find((account) => account.email === 'e18@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  function contest(id: string, body: object) {
    return authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/commands/contest_evaluation`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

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

  /** Answers an administered exercise correctly and waits for its evaluation. */
  async function pass(id: string, exerciseId: string) {
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
  }

  /** The item that replaced `itemId`, once admitted to the pool. */
  async function replacementOf(id: string, itemId: string): Promise<string> {
    const snapshot = await eventually(() => client.getProject(id), (project) => (project.exercisePreparations ?? []).some((entry) => entry.replacesItemId === itemId && entry.status === 'admitted'), 'No admitted replacement.', 120_000);
    return snapshot.exercisePreparations!.find((entry) => entry.replacesItemId === itemId && entry.status === 'admitted')!.itemId!;
  }

  /** Administers t1 L1 until `itemId` is shown, passing every exercise on the way; returns that exercise. */
  async function administerItem(id: string, itemId: string): Promise<string> {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const before = new Set(((await client.getProject(id)).exercises ?? []).map((exercise) => exercise.exerciseId));
      await client.administerExercise(id, { commandId: newCommandId(), targetId: 't1', level: 1 });
      const snapshot = await eventually(() => client.getProject(id), (project) => (project.exercises ?? []).some((exercise) => !before.has(exercise.exerciseId)), 'No new exercise.', 120_000);
      const exerciseId = snapshot.exercises!.find((exercise) => !before.has(exercise.exerciseId))!.exerciseId;
      const view = await client.getExercise(id, exerciseId);
      await pass(id, exerciseId);
      if (view.item?.itemId === itemId) return exerciseId;
    }
    throw new Error(`Item ${itemId} was never administered.`);
  }

  it('a contested replacement reaches the threshold: no third automatic work, the target is marked for review, nothing is revoked', async () => {
    const { id, exerciseId, itemId: first } = await evaluatedPass('Catena di contestazioni');
    expect((await contest(id, { commandId: newCommandId(), exerciseId, reason: 'La domanda era ambigua' })).status).toBeLessThan(300);
    const second = await replacementOf(id, first);
    const secondExercise = await administerItem(id, second);
    const accessBefore = (await client.getProject(id)).focus.access;
    const evaluationsBefore = (await allEvents(id)).filter((event) => event.type === 'exercise_evaluation_completed').length;

    // Two tabs contest the replacement at once: the chain stops once, never queues a third work.
    const results = await Promise.all([
      contest(id, { commandId: newCommandId(), exerciseId: secondExercise, reason: 'Ancora ambigua' }),
      contest(id, { commandId: newCommandId(), exerciseId: secondExercise, reason: 'Ancora ambigua' }),
    ]);
    expect(results.some((response) => response.status < 300)).toBe(true);
    await delay(5_000);
    const snapshot = await client.getProject(id);
    expect((snapshot.exercisePreparations ?? []).filter((entry) => entry.replacesItemId === second)).toEqual([]);
    expect(snapshot.exercisePreparations?.find((entry) => entry.itemId === second)?.retirement).toMatchObject({ reason: 'contested' });

    // The stop is observable once, with the target and the whole chain, and the snapshot shows the target to review.
    const stops = (await allEvents(id)).filter((event) => /chain|target_review/.test(event.type));
    expect(stops).toHaveLength(1);
    for (const reference of ['t1', first, second]) expect(JSON.stringify(stops[0])).toContain(reference);
    expect(JSON.stringify(snapshot)).toMatch(/target da rivedere|targetReview/i);
    // No pedagogical outcome is invented and nothing already granted is revoked.
    expect(snapshot.focus.access).toEqual(accessBefore);
    expect((await allEvents(id)).filter((event) => event.type === 'exercise_evaluation_completed')).toHaveLength(evaluationsBefore);
  }, 900_000);

  it('a manual retirement does not count: one contest after it still gets an automatic replacement', async () => {
    const { id, itemId: first } = await evaluatedPass('Ritiro manuale e contestazione');
    await client.retireExerciseItem(id, { commandId: newCommandId(), itemId: first, note: 'Opzioni troppo simili' });
    const second = await replacementOf(id, first);
    const secondExercise = await administerItem(id, second);
    expect((await contest(id, { commandId: newCommandId(), exerciseId: secondExercise })).status).toBeLessThan(300);
    // Only one contest in the lineage: below the threshold of two, the replacement is queued as usual.
    await replacementOf(id, second);
    expect((await allEvents(id)).filter((event) => /chain|target_review/.test(event.type))).toEqual([]);
  }, 900_000);

  it('a manual retirement between two contests breaks the chain: only consecutive contests count (E18 implementer)', async () => {
    const { id, exerciseId, itemId: first } = await evaluatedPass('Catena interrotta');
    expect((await contest(id, { commandId: newCommandId(), exerciseId, reason: 'Ambigua' })).status).toBeLessThan(300);
    const second = await replacementOf(id, first);
    await client.retireExerciseItem(id, { commandId: newCommandId(), itemId: second, note: 'Ritiro manuale' });
    const third = await replacementOf(id, second);
    const thirdExercise = await administerItem(id, third);
    expect((await contest(id, { commandId: newCommandId(), exerciseId: thirdExercise, reason: 'Ancora ambigua' })).status).toBeLessThan(300);
    // Two contests in the lineage, but not consecutive: the replacement is queued and no stop is published.
    await replacementOf(id, third);
    expect((await allEvents(id)).filter((event) => /chain|target_review/.test(event.type))).toEqual([]);
    expect((await client.getProject(id)).targetReviews).toBeUndefined();
  }, 900_000);
});
