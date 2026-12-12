// FIXR10: review findings of R10 («Confermare patch e aggiornare le prestazioni»), through the public API with Postgres, web, worker
// and a controlled provider: real exercises and evidence before the patch, real pool items when Esercizi must react.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import type { ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administerExercise, createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
let nextPatch: unknown = null;
const performanceId = crypto.randomUUID();

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

/** Closed items by level (multiple choice at 1, completion at 2) and an open one at 3: the answers in `passed` are right. */
const poolItem = (request: { itemId: string; knowledgeTarget: string; level: number; targetRevision: string; difficultyBand?: string }): object => ({
  itemId: request.itemId, knowledgeTarget: request.knowledgeTarget, targetRevision: request.targetRevision, memoryMeasurement: 'none',
  difficultyBand: request.difficultyBand ?? 'intermediate', level: request.level, estimatedDurationSeconds: 45, version: 1, status: 'draft',
  ...(request.level === 1 ? {
    type: 'multiple_choice', prompt: `Domanda ${request.itemId}: quale join conserva le righe senza corrispondenza a sinistra?`,
    options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
  } : request.level === 2 ? {
    type: 'completion', prompt: `Completa ${request.itemId}: la join che conserva le righe senza corrispondenza a sinistra è …`, ordered: true,
    spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'] }],
  } : {
    type: 'open_short', prompt: `Scenario ${request.itemId}: spiega perché un ordine ha un solo cliente.`, referenceAnswer: 'La chiave del cliente.',
    evaluation: { criteria: [{ id: 'c1', text: 'Parla della chiave del cliente' }] },
  }),
});

type Preparation = NonNullable<ProjectSnapshot['exercisePreparations']>[number];
const preparationsOf = async (id: string): Promise<Preparation[]> => (await client.getProject(id)).exercisePreparations ?? [];

async function settled(id: string): Promise<Preparation[]> {
  let last: Preparation[] = [];
  await expect.poll(async () => { last = await preparationsOf(id); return last.length > 0 && last.every((entry) => entry.status !== 'pending'); }, { timeout: 90_000, interval: 100 }).toBe(true);
  return last;
}

async function studying(topic: string): Promise<{ id: string; sessionId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await expect.poll(async () => (await client.getProject(id)).status, { timeout: 60_000 }).toBe('ready');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(id)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: (await client.getProject(id)).roadmap!.version });
  await settled(id);
  const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins', newChat: true });
  return { id, sessionId: activation.refs.sessionId! };
}

/** A real pass on the target: exercises chosen by the code, answered correctly and evaluated, up to one of the required level (2). */
async function passed(id: string, targetId: string): Promise<void> {
  for (let level = 0; level < 2;) {
    const receipt = await administerExercise(client, id, { commandId: newCommandId(), targetId });
    let exerciseId = receipt.refs.exerciseId;
    if (receipt.status !== 'completed') {
      const preparations = await settled(id);
      const asked = preparations.find((entry) => entry.workId === receipt.refs.workId);
      expect(asked?.status, `the preparation of ${targetId}: ${JSON.stringify(asked)} receipt ${JSON.stringify(receipt)}`).toBe('admitted');
      await expect.poll(async () => (await client.getProject(id)).exercises?.find((exercise) => exercise.targetId === targetId && exercise.phase !== 'evaluated')?.exerciseId, { timeout: 90_000 }).toBeDefined();
      exerciseId = (await client.getProject(id)).exercises!.find((exercise) => exercise.targetId === targetId && exercise.phase !== 'evaluated')!.exerciseId;
    }
    const item = (await client.getExercise(id, exerciseId!)).item!;
    level = item.level;
    const response = item.type === 'multiple_choice' ? { type: 'multiple_choice', selectedOptionIds: ['o1'] } as const : { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } as const;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: exerciseId!, answer: { kind: 'answer', response } });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: exerciseId!, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(id, exerciseId!)).phase, { timeout: 60_000 }).toBe('evaluated');
  }
}

async function confirmed(id: string, operations: unknown[], request: string): Promise<ProjectSnapshot> {
  nextPatch = { operations };
  const before = await client.getProject(id);
  await client.requestRoadmapPatch(id, { commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, ...(before.roadmapPatch ? { expectedPatchVersion: before.roadmapPatch.version } : {}), request });
  let proposed = before;
  await expect.poll(async () => { proposed = await client.getProject(id); return proposed.roadmapPatch?.version === (before.roadmapPatch?.version ?? 0) + 1 ? proposed.roadmapPatch.status : 'waiting'; }, { timeout: 60_000, interval: 100 }).toBe('proposed');
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/commands/confirm_roadmap_patch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
    commandId: newCommandId(), workId: proposed.roadmapPatch!.workId, expectedRoadmapVersion: proposed.roadmap!.version, expectedPatchVersion: proposed.roadmapPatch!.version,
  }) });
  expect(response.status, await response.clone().text()).toBe(200);
  return client.getProject(id);
}

const statusOf = (promise: Promise<unknown>) => promise.then(() => 200, (error: { status?: number }) => error.status ?? 0);
const conceptProgress = (snapshot: ProjectSnapshot, conceptId: string) => snapshot.focus!.availability.find((entry) => entry.conceptId === conceptId);

describe('FIXR10: confirmed patches and the areas that own their consequences', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        let name = input.tools[0]!.function.name;
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const generated = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; targetId?: string; level?: number; targetRevision?: string; difficultyBand?: string; draft?: object } : {};
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1',
          concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'old', title: 'Vecchio nodo', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [
            { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
            { id: 't2', conceptId: 'joins', revision: '1', statement: 'Scegliere una join', requiredLevel: 2 },
            { id: 'o1', conceptId: 'old', revision: '1', statement: 'Ricordare il vecchio nodo', requiredLevel: 2 },
          ],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'old'] }],
        };
        else if (name === 'propose_roadmap_patch') output = nextPatch;
        else if (input.model === 'tutor') {
          name = 'ask';
          output = { conceptId: 'joins', intent: 'Capire', presentation: { message: 'Dimmi.' }, response: { kind: 'free_text' } };
        }
        else if (name === 'submit_exercise_draft') output = { item: poolItem({ itemId: generated.itemId!, knowledgeTarget: generated.targetId ?? 't1', level: generated.level!, targetRevision: generated.targetRevision!, ...(generated.difficultyBand ? { difficultyBand: generated.difficultyBand } : {}) }) };
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: generated.draft };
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
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixr10@example.test', password: 'a-long-fixr10-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('resolves a chain of revisions of one target in the same patch: one retirement of each original item, replacements on the final revision', async () => {
    const { id } = await studying('Revisioni in catena');
    const original = (await settled(id)).filter((entry) => entry.status === 'admitted' && entry.targetId === 't1' && entry.targetRevision === '1');
    expect(original.length).toBeGreaterThan(0);
    const after = await confirmed(id, [
      { type: 'update_target', targetId: 't1', change: { kind: 'same_objective', statement: 'Spiegare una join con parole nuove', requiredLevel: 2 } },
      { type: 'update_target', targetId: 't1', change: { kind: 'same_objective', statement: 'Spiegare una join con un esempio', requiredLevel: 2 } },
    ], 'Riformula due volte il primo obiettivo');
    const finalRevision = after.roadmap!.proposal!.targets.find((target) => target.id === 't1')!.revision;
    expect(finalRevision).toBe('3');
    const replacements = (await settled(id)).filter((entry) => entry.replacesItemId && original.some((item) => item.itemId === entry.replacesItemId));
    expect(replacements.map((entry) => entry.replacesItemId).sort()).toEqual(original.map((item) => item.itemId).sort());
    expect(replacements.every((entry) => entry.targetRevision === finalRevision)).toBe(true);
    const retired = await database.pool.query<{ item_id: string; new_revision: string | null }>(`SELECT item_id, new_revision FROM exercise_item_retirements WHERE project_id = $1 AND reason = 'revision_changed'`, [id]);
    expect(retired.rows.filter((row) => original.some((item) => item.itemId === row.item_id)).map((row) => [row.item_id, row.new_revision]).sort()).toEqual(original.map((item) => [item.itemId, finalRevision]).sort());
  }, 600_000);

  it('shows «da riconfermare» from the backend after a confirmed revision of a target with real evidence, keeping the historical progress', async () => {
    const { id } = await studying('Riconferma dopo revisione');
    await passed(id, 't1');
    const before = await client.getProject(id);
    expect(before.focus!.availability.find((entry) => entry.conceptId === 'joins')!.reconfirmTargetIds).toEqual([]);
    const after = await confirmed(id, [{ type: 'update_target', targetId: 't1', change: { kind: 'same_objective', statement: 'Spiegare una join con parole nuove', requiredLevel: 2 } }], 'Riformula il primo obiettivo');
    const joins = conceptProgress(after, 'joins')!;
    expect(joins.reconfirmTargetIds).toEqual(['t1']);
    expect(joins.learnedTargetCount).toBe(1);
  }, 600_000);

  it('persists the node milestones the commit derives, so a later patch does not take a learned node back', async () => {
    const { id } = await studying('Milestone dopo divisione');
    await passed(id, 't1');
    await passed(id, 't2');
    expect(conceptProgress(await client.getProject(id), 'joins')!.progress).toBe('learned');
    const split = await confirmed(id, [{ type: 'split_concept', conceptId: 'joins', concepts: [
      { id: 'inner', title: 'Inner join', estimatedMinutes: 30, prerequisiteIds: [] },
      { id: 'outer', title: 'Outer join', estimatedMinutes: 30, prerequisiteIds: ['inner'] },
    ], targetAssignments: [{ targetId: 't1', conceptId: 'inner' }, { targetId: 't2', conceptId: 'outer' }] }], 'Dividi le join');
    expect(conceptProgress(split, 'inner')!.progress).toBe('learned');
    const replaced = await confirmed(id, [{ type: 'update_target', targetId: 't1', change: { kind: 'new_objective', target: { id: 't9', revision: '1', statement: 'Spiegare una semi join', requiredLevel: 2 } } }], 'Sostituisci il primo obiettivo');
    expect(conceptProgress(replaced, 'inner')!.progress).toBe('learned');
    expect(conceptProgress(replaced, 'inner')!.learnedTargetCount).toBe(0);
  }, 600_000);

  it('keeps the sessions of an archived node as history but refuses new activities on them, active or suspended', async () => {
    const { id, sessionId: joinsSession } = await studying('Sessioni archiviate');
    let version = (await client.getProject(id)).focus!.activationVersion;
    const oldSession = (await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: version, nodeId: 'old', access: 'learner_request', newChat: true })).refs.sessionId!;
    version = (await client.getProject(id)).focus!.activationVersion;
    // Back on «joins»: the session of «old» is suspended, then «old» leaves the path.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: version, nodeId: 'joins', sessionId: joinsSession });
    await confirmed(id, [{ type: 'remove_concept', conceptId: 'old' }], 'Togli il vecchio nodo');
    version = (await client.getProject(id)).focus!.activationVersion;
    expect(await statusOf(client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: version, nodeId: 'old', sessionId: oldSession })), 'the suspended session of an archived node was resumed').toBe(409);
    expect(await statusOf(client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: version, nodeId: 'old', access: 'learner_request', newChat: true })), 'a new session opened on an archived node').toBe(409);
    expect((await client.getProject(id)).focus!.sessions.find((session) => session.sessionId === oldSession)).toBeDefined();

    // The active node is archived: its conversation stays, new turns are refused.
    const { id: second, sessionId } = await studying('Nodo attivo archiviato');
    await confirmed(second, [
      { type: 'add_concept', concept: { id: 'next', title: 'Successivo', estimatedMinutes: 30, prerequisiteIds: [] }, targets: [{ id: 'n1', revision: '1', statement: 'Fare il passo dopo', requiredLevel: 2 }] },
      { type: 'upsert_performance', performance: { id: performanceId, description: 'Scrivere query', conceptIds: ['next', 'old'] } },
      { type: 'remove_concept', conceptId: 'joins' },
    ], 'Togli le join');
    const focus = (await client.getProject(second)).focus!;
    expect(await statusOf(client.sendTutorMessage(second, { commandId: newCommandId(), sessionId, expectedActivationVersion: focus.activationVersion, text: 'Continuiamo?' })), 'a new turn on an archived node').toBe(409);
    expect(focus.sessions.find((session) => session.sessionId === sessionId)).toBeDefined();
  }, 600_000);
});
