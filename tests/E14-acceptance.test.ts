// Acceptance tests written by the orchestrator BEFORE the implementation of E14.
// The implementer may change it, but every change is compared against the saved original and must be justified
// under «Modifiche ai test di acceptance» in decisions/E14.md. The behaviour asserted below must not change;
// fixtures, names and output shapes may be adapted (the orchestrator could not run this file).
// Unknown at writing time, to be adapted: the commands for a manual retirement and for «Riprova generazione» (here
// `retireExerciseItem` with `itemId` + `note` and `retryItemReplacement` with the failed `workId`), where the tester
// surface exposes them, and the fields that show a replacement (here `replacesItemId` on the preparation view).
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();
const tutorScript: object[] = [];
let generatorCalls = 0;
// While set, the Reviewer puts every new draft on hold: the replacement fails.
let reviewerHolds = false;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const poolItem = {
  itemId: 'e14-item', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
};

type Preparation = NonNullable<ProjectSnapshot['exercisePreparations']>[number] & { replacesItemId?: string };
// The replacement commands do not exist in the SDK yet.
type RetireClient = MentatClient & {
  retireExerciseItem(projectId: string, input: { commandId: string; itemId: string; note: string }): Promise<unknown>;
  retryItemReplacement(projectId: string, input: { commandId: string; workId: string }): Promise<unknown>;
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

async function studying(topic: string): Promise<{ id: string; sessionId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
  const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  return { id, sessionId: activation.refs.sessionId! };
}

// Administers one exercise through the Tutor, answers it wrongly and waits for its evidence.
async function evaluatedExercise(id: string, sessionId: string, text: string): Promise<{ exerciseId: string; itemId: string }> {
  tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
  const before = (await client.getProject(id)).exercises?.length ?? 0;
  await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
  const administered = await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > before, 'Exercise missing.');
  const exercise = administered.exercises!.at(-1)!;
  await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o2'] } } });
  await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'easy' });
  const evaluated = await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.phase === 'evaluated', 'Outcome missing.');
  // The item identity of the administration (adapt to the field the exercise view exposes).
  return { exerciseId: exercise.exerciseId, itemId: JSON.stringify(evaluated).match(/"itemId":"([^"]+)"/)![1]! };
}

const replacementsOf = (snapshot: ProjectSnapshot, itemId: string) => (snapshot.exercisePreparations as Preparation[] | undefined ?? []).filter((entry) => entry.replacesItemId === itemId);

describe('E14 acceptance: a retired item is never proposed again, is replaced once and keeps its history', () => {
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
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        };
        else if (input.model === 'tutor') {
          const next = tutorScript.shift() ?? { name: 'ask', args: { conceptId: 'joins', intent: 'Capire', presentation: { message: 'Dimmi.' }, response: { kind: 'free_text' } } };
          name = (next as { name: string }).name;
          output = (next as { args: object }).args;
        }
        else if (name === 'submit_exercise_draft') { generatorCalls += 1; output = { item: { ...poolItem, itemId: preparation.itemId } }; }
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else if (reviewerHolds) output = { decision: 'hold', rationale: 'Ambiguo.', unresolvedSubstantialIssue: true, item: preparation.draft };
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e14@example.test', password: 'a-long-e14-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    // The owner is a tester (I01): the manual retirement is a tester action on the owner's own data.
    const self = (await client.listAccounts()).find((account) => account.email === 'e14@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('a manual retirement needs a note, is final, keeps the evidence, queues exactly one replacement and the item is never proposed again', async () => {
    const { id, sessionId } = await studying('Ritiro');
    const seen = await evaluatedExercise(id, sessionId, 'Mettimi alla prova');
    const retire = client as RetireClient;

    await expect(retire.retireExerciseItem(id, { commandId: newCommandId(), itemId: seen.itemId, note: '' })).rejects.toMatchObject({ status: 400 });
    const commandId = newCommandId();
    await retire.retireExerciseItem(id, { commandId, itemId: seen.itemId, note: 'Distrattore ambiguo' });
    // A replayed command and a duplicate retirement queue no further replacement.
    await retire.retireExerciseItem(id, { commandId, itemId: seen.itemId, note: 'Distrattore ambiguo' });
    await retire.retireExerciseItem(id, { commandId: newCommandId(), itemId: seen.itemId, note: 'Di nuovo' }).catch(() => undefined);

    const replaced = await eventually(() => client.getProject(id), (view) => replacementsOf(view, seen.itemId).some((entry) => entry.status === 'admitted'), 'Replacement missing.');
    const replacements = replacementsOf(replaced, seen.itemId);
    expect(replacements).toHaveLength(1);
    expect(replacements[0]).toMatchObject({ status: 'admitted', level: 1, targetId: 't1' });
    expect(replacements[0]!.itemId).not.toBe(seen.itemId);

    // The retired item and its evidence stay in the history.
    expect(await client.getExercise(id, seen.exerciseId)).toMatchObject({ phase: 'evaluated' });

    // New choices never propose the retired item again.
    const next = await evaluatedExercise(id, sessionId, 'Un’altra prova');
    expect(next.itemId).not.toBe(seen.itemId);
  }, 400_000);

  it('a held replacement is «sostituzione non riuscita» without automatic retries, and «Riprova generazione» is a separate tracked work', async () => {
    const { id, sessionId } = await studying('Sostituzione fallita');
    const seen = await evaluatedExercise(id, sessionId, 'Mettimi alla prova');
    const retire = client as RetireClient;

    reviewerHolds = true;
    await retire.retireExerciseItem(id, { commandId: newCommandId(), itemId: seen.itemId, note: 'Errore nel testo' });
    const failed = await eventually(() => client.getProject(id), (view) => replacementsOf(view, seen.itemId).some((entry) => entry.status === 'hold' || entry.status === 'failed'), 'Failed replacement missing.');
    const attempt = replacementsOf(failed, seen.itemId)[0]!;
    expect(attempt.failure).toBeTruthy();
    // No automatic retry.
    const callsAfterFailure = generatorCalls;
    await delay(5_000);
    expect(generatorCalls).toBe(callsAfterFailure);
    expect(replacementsOf(await client.getProject(id), seen.itemId)).toHaveLength(1);

    reviewerHolds = false;
    await retire.retryItemReplacement(id, { commandId: newCommandId(), workId: attempt.workId });
    const retried = await eventually(() => client.getProject(id), (view) => replacementsOf(view, seen.itemId).some((entry) => entry.status === 'admitted'), 'Retried replacement missing.');
    const all = replacementsOf(retried, seen.itemId);
    expect(all).toHaveLength(2);
    expect(all.find((entry) => entry.status === 'admitted')!.workId).not.toBe(attempt.workId);
  }, 400_000);
});
