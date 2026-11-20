// FIXE13: review findings of E13 («Generazione contestuale privata»), through the public API, the CLI and a controlled provider.
// Every item carries its own id in its prompt, so a copy of a derived exercise is recognizable anywhere it survives.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const performanceId = crypto.randomUUID();

interface GeneratorRequest { itemId: string; level: number; seenExercises?: { prompt: string; options?: string[]; leftItems?: string[]; errors?: Record<string, unknown> }[]; chatSummary?: string }
interface Gate { when: (request: GeneratorRequest) => boolean; entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void>; answered: PromiseWithResolvers<void> }

let environment: TestEnvironment;
let server: Server;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
const tutorScript: object[] = [];
const draftRequests: GeneratorRequest[] = [];
let gate: Gate | null = null;
type Draft = (itemId: string, level: number) => object;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const base = (itemId: string, level: number, type: string) => ({ itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level, type, estimatedDurationSeconds: 45, version: 1, status: 'draft' });
const choiceItem: Draft = (itemId, level) => ({
  ...base(itemId, level, 'multiple_choice'), prompt: `Domanda ${itemId}: quale join conserva le righe senza corrispondenza?`,
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }, { id: 'o3', text: 'CROSS JOIN', correct: false }],
});
const openItem: Draft = (itemId, level) => ({
  ...base(itemId, level, 'open_short'), prompt: `Scenario ${itemId}: spiega perché un ordine ha un solo cliente.`, referenceAnswer: `Soluzione ${itemId}: la chiave del cliente.`,
  evaluation: { criteria: [{ id: 'c1', text: 'Parla della chiave del cliente' }, { id: 'c2', text: 'Dice che il cliente è uno solo' }] },
});
const matchingItem: Draft = (itemId, level) => ({
  ...base(itemId, level, 'matching'), prompt: `Associazioni ${itemId}: collega ogni concetto alla sua funzione.`,
  leftItems: [{ id: 'l1', text: 'Chiave primaria', correctOptionId: 'r1' }, { id: 'l2', text: 'Chiave esterna', correctOptionId: 'r2' }, { id: 'l3', text: 'Indice', correctOptionId: 'r3' }],
  rightOptions: [{ id: 'r1', text: 'Identifica una riga' }, { id: 'r2', text: 'Collega due tabelle' }, { id: 'r3', text: 'Accelera le ricerche' }, { id: 'r4', text: 'Conserva una vista' }],
});
const completionItem: Draft = (itemId, level) => ({
  ...base(itemId, level, 'completion'), prompt: `Completamento ${itemId}: una join esterna sinistra conserva le righe di ___ e le righe corrispondenti di ___.`, ordered: true,
  spaces: [{ id: 's1', acceptedAnswers: ['sinistra'] }, { id: 's2', acceptedAnswers: ['destra'] }],
});
const defaultDraft: Draft = (itemId, level) => level === 1 ? choiceItem(itemId, 1) : openItem(itemId, level);
let draftFor: Draft = defaultDraft;

async function projectView(projectId: string) { return client.getProject(projectId); }

async function approvedProject(topic: string): Promise<{ projectId: string; pool: string[] }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await expect.poll(async () => (await projectView(id)).status, { timeout: 60_000 }).toBe('ready');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await projectView(id)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: (await projectView(id)).roadmap!.version });
  await expect.poll(async () => { const entries = (await projectView(id)).exercisePreparations ?? []; return entries.length > 0 && entries.every((entry) => entry.status !== 'pending'); }, { timeout: 90_000 }).toBe(true);
  const admitted = (await projectView(id)).exercisePreparations!.filter((entry) => entry.status === 'admitted');
  expect(admitted.length, 'the background pool admitted nothing').toBeGreaterThan(0);
  return { projectId: id, pool: admitted.map((entry) => entry.workId) };
}

async function newSession(projectId: string): Promise<string> {
  const version = (await projectView(projectId)).focus?.activationVersion ?? 0;
  const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: version, nodeId: 'joins' });
  return activation.refs.sessionId!;
}

async function administered(projectId: string, level: 1 | 2 | 3): Promise<string> {
  const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level });
  if (receipt.status !== 'completed') throw new Error(`The exercise was not administered at once: ${receipt.status}`);
  return receipt.refs.exerciseId!;
}

type Response = { type: 'multiple_choice'; selectedOptionIds: string[] } | { type: 'open_short'; text: string } | { type: 'matching'; pairs: { leftId: string; rightId: string }[] } | { type: 'completion'; answers: { spaceId: string; value: string }[] };
async function answered(projectId: string, exerciseId: string, response: Response): Promise<void> {
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response } });
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
}

async function prepare(projectId: string, level: 1 | 2 | 3): Promise<string> {
  return (await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level })).workId!;
}
async function admittedPreparation(projectId: string, workId: string): Promise<void> {
  await expect.poll(async () => (await projectView(projectId)).exercisePreparations?.find((entry) => entry.workId === workId)?.status, { timeout: 90_000 }).toBe('admitted');
}

async function sayInSession(projectId: string, sessionId: string, text: string): Promise<void> {
  const before = (await projectView(projectId)).conversation?.entries.length ?? 0;
  const version = (await projectView(projectId)).focus!.activationVersion;
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text });
  await expect.poll(async () => { const view = await projectView(projectId); return view.conversation?.sessionId === sessionId && (view.conversation.entries.length ?? 0) >= before + 2 && view.conversation.status === 'idle'; }, { timeout: 60_000 }).toBe(true);
}

/** Every page of the public history, as text; a page the API cannot serve fails the call. */
async function historyText(projectId: string): Promise<string> {
  const pages: unknown[] = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(projectId, before, 100);
    pages.push(page);
    if (page.nextBefore === undefined || page.nextBefore === null) break;
    before = page.nextBefore;
  }
  return JSON.stringify(pages);
}

async function exists(sql: string, values: unknown[]): Promise<boolean> {
  return ((await database.pool.query(sql, values)).rowCount ?? 0) > 0;
}

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', async () => {
      const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      let name = input.tools[0]!.function.name;
      const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
      const request_ = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as GeneratorRequest & { draft?: object } : {} as GeneratorRequest & { draft?: object };
      let output: unknown;
      if (name === 'propose_roadmap') output = {
        version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      };
      else if (input.model === 'summary') output = { summary: 'Lavora in un negozio e preferisce esempi di vendita.' };
      else if (input.model === 'tutor') {
        const next = tutorScript.shift() ?? { name: 'ask', args: { conceptId: 'joins', intent: 'Capire il contesto', presentation: { message: 'Dove usi le join?' }, response: { kind: 'free_text' } } };
        name = (next as { name: string }).name;
        output = (next as { args: object }).args;
      }
      else if (name === 'submit_exercise_draft') {
        draftRequests.push(request_);
        const held = gate && gate.when(request_) ? gate : null;
        if (held) { gate = null; held.entered.resolve(); await held.release.promise; }
        output = { item: draftFor(request_.itemId, request_.level) };
        response.once('close', () => held?.answered.resolve());
      }
      else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      else if (name === 'submit_verdict') output = { criteria: [{ id: 'c1', met: false, quote: null }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] };
      else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: request_.draft };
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
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixe13@example.test', password: 'a-long-fixe13-password', birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
}, 180_000);

afterAll(async () => {
  gate?.release.resolve();
  await database?.pool.end();
  await environment?.close();
  if (server) { const closed = once(server, 'close'); server.close(); await closed; }
}, 60_000);

describe('FIXE13: what the generator learns of the learner’s errors', () => {
  it('receives the elements and the wrong choices of a matching and of a completion exercise as text, not only their outcome', async () => {
    draftFor = (itemId, level) => level === 1 ? matchingItem(itemId, 1) : completionItem(itemId, 2);
    const { projectId } = await approvedProject('Errori di associazioni e completamenti');
    await newSession(projectId);
    const matching = await administered(projectId, 1);
    await answered(projectId, matching, { type: 'matching', pairs: [{ leftId: 'l1', rightId: 'r2' }, { leftId: 'l2', rightId: 'r1' }, { leftId: 'l3', rightId: 'r3' }] });
    const completion = await administered(projectId, 2);
    await answered(projectId, completion, { type: 'completion', answers: [{ spaceId: 's1', value: 'centro' }, { spaceId: 's2', value: 'destra' }] });

    const workId = await prepare(projectId, 1);
    await expect.poll(() => draftRequests.find((entry) => entry.itemId === workId), { timeout: 60_000 }).toBeDefined();
    const seen = draftRequests.find((entry) => entry.itemId === workId)!.seenExercises!;
    const matchingEntry = seen.find((entry) => entry.prompt.startsWith('Associazioni'))!;
    const completionEntry = seen.find((entry) => entry.prompt.startsWith('Completamento'))!;
    // The exercise is recognizable by its two columns, and the error says which element was joined to which wrong option.
    expect(JSON.stringify(matchingEntry)).toEqual(expect.stringContaining('Indice'));
    expect(JSON.stringify(matchingEntry)).toEqual(expect.stringContaining('Conserva una vista'));
    expect(JSON.stringify(matchingEntry.errors)).toEqual(expect.stringContaining('Chiave primaria'));
    expect(JSON.stringify(matchingEntry.errors)).toEqual(expect.stringContaining('Collega due tabelle'));
    expect(JSON.stringify(matchingEntry.errors)).toEqual(expect.stringContaining('Chiave esterna'));
    expect(JSON.stringify(matchingEntry.errors)).not.toContain('Indice');
    // Only the space that was wrong is reported, with what the learner wrote.
    expect(JSON.stringify(completionEntry.errors)).toEqual(expect.stringContaining('s1'));
    expect(JSON.stringify(completionEntry.errors)).toEqual(expect.stringContaining('centro'));
    expect(JSON.stringify(completionEntry.errors)).not.toContain('destra');
  }, 500_000);
});

describe('FIXE13: erasing a session removes everything derived from it', () => {
  // A (first session) → B (made from A's errors, shown and answered in the second session) → C (made from B) and D (independent, second session).
  type Scenario = { projectId: string; pool: string[]; first: string; a: string; b: string; c: string; d: string; workB: string; workC: string; evidenceA: string; evidenceB: string; evidenceD: string };
  // Built once, by the first test that needs it (`expect.poll` only works inside a test).
  let built: Promise<Scenario> | undefined;
  const evidenceOf = async (exerciseId: string) => (await database.pool.query<{ id: string }>('SELECT id FROM exercise_evidences WHERE exercise_id=$1', [exerciseId])).rows[0]!.id;

  const build = async (): Promise<Scenario> => {
    draftFor = defaultDraft;
    const { projectId, pool } = await approvedProject('Cancellazione dei derivati');
    const first = await newSession(projectId);
    const a = await administered(projectId, 1);
    await answered(projectId, a, { type: 'multiple_choice', selectedOptionIds: ['o2'] });
    // B is made from A's errors; at level 3 nothing else of the pool can be offered, so it is the one shown in the second session.
    const workB = await prepare(projectId, 3);
    await admittedPreparation(projectId, workB);
    expect((await database.pool.query<{ provenance: { seenExerciseIds: string[] } }>('SELECT provenance FROM exercise_preparations WHERE work_id=$1', [workB])).rows[0]!.provenance.seenExerciseIds).toEqual([a]);
    await newSession(projectId);
    const b = await administered(projectId, 3);
    expect((await client.getExercise(projectId, b)).item!.prompt).toContain(workB);
    await answered(projectId, b, { type: 'open_short', text: 'Risposta riservata di B.' });
    const evidenceB = await evidenceOf(b);
    // C is made from B. A left the twelve exercises the generator is told about, so C names only B (and B's evidence).
    const workC = await prepare(projectId, 3);
    await admittedPreparation(projectId, workC);
    await database.pool.query(`UPDATE exercise_preparations SET provenance = provenance || jsonb_build_object('seenExerciseIds', to_jsonb(ARRAY[$2::text]), 'evidenceIds', to_jsonb(ARRAY[$3::text])) WHERE work_id=$1`, [workC, b, evidenceB]);
    const c = await administered(projectId, 3);
    expect((await client.getExercise(projectId, c)).item!.prompt).toContain(workC);
    await answered(projectId, c, { type: 'open_short', text: 'Risposta riservata di C.' });
    // An exercise of the second session that comes from the pool, with nothing of the first session behind it.
    const d = await administered(projectId, 2);
    await answered(projectId, d, { type: 'open_short', text: 'Risposta indipendente di D.' });
    const scenario = { projectId, pool, first, a, b, c, d, workB, workC, evidenceA: await evidenceOf(a), evidenceB, evidenceD: await evidenceOf(d) };
    expect(await historyText(projectId)).toContain('Risposta riservata di B.');
    await environment.runCli(['erase', '--session', first]);
    return scenario;
  };
  const erased = () => built ??= build();

  it('removes the items made from the erased exercises and, transitively, those made from those items, with their administrations', async () => {
    const scenario = await erased();
    for (const workId of [scenario.workB, scenario.workC]) expect(await exists('SELECT 1 FROM exercise_preparations WHERE work_id=$1', [workId]), `the preparation ${workId} survives`).toBe(false);
    for (const exerciseId of [scenario.a, scenario.b, scenario.c]) expect(await exists('SELECT 1 FROM exercise_administrations WHERE id=$1', [exerciseId]), `the administration ${exerciseId} survives`).toBe(false);
    for (const id of [scenario.evidenceA, scenario.evidenceB]) expect(await exists('SELECT 1 FROM exercise_evidences WHERE id=$1', [id])).toBe(false);
  }, 600_000);

  it('keeps what does not come from the erased session: the pool made before it and an independent exercise of the second session, with its evidence', async () => {
    const scenario = await erased();
    expect((await database.pool.query(`SELECT work_id FROM exercise_preparations WHERE work_id = ANY($1::uuid[]) AND status='admitted'`, [scenario.pool])).rowCount).toBe(scenario.pool.length);
    expect(await exists('SELECT 1 FROM exercise_administrations WHERE id=$1', [scenario.d])).toBe(true);
    expect(await exists('SELECT 1 FROM exercise_evidences WHERE id=$1', [scenario.evidenceD])).toBe(true);
    expect(await historyText(scenario.projectId)).toContain('Risposta indipendente di D.');
  }, 600_000);

  it('serves every page of the public history with no copy of the derived exercises, their answers or their events in the second session', async () => {
    const scenario = await erased();
    const history = await historyText(scenario.projectId);
    for (const text of ['Risposta riservata di B.', 'Risposta riservata di C.', scenario.workB, scenario.workC, scenario.a, scenario.b, scenario.c, scenario.evidenceA, scenario.evidenceB]) expect(history, `the history still holds ${text}`).not.toContain(text);
  }, 600_000);
});

describe('FIXE13: the chain of incremental chat summaries', () => {
  it('removes an item made from a later summary that extends one built from the erased session', async () => {
    draftFor = defaultDraft;
    const { projectId, pool } = await approvedProject('Catena dei riassunti');
    const first = await newSession(projectId);
    await sayInSession(projectId, first, 'Lavoro in un negozio di scarpe.');
    const workOne = await prepare(projectId, 1);
    await admittedPreparation(projectId, workOne);
    const second = await newSession(projectId);
    await sayInSession(projectId, second, 'Mi servono esempi con le viste.');
    const workTwo = await prepare(projectId, 1);
    await admittedPreparation(projectId, workTwo);

    const summaries = await database.pool.query<{ id: string; based_on_id: string | null; entries_of_first: number }>(
      `SELECT s.id, s.based_on_id, (SELECT count(*)::int FROM tutor_entries e WHERE e.session_id=$2 AND e.id = ANY(s.source_entry_ids)) AS entries_of_first
       FROM context_summaries s WHERE s.project_id=$1 AND s.kind='chat' ORDER BY s.created_at, s.covered_seq`, [projectId, first]);
    // The premise: the later summary only lists the new entries and reaches the first one through the chain.
    expect(summaries.rows).toHaveLength(2);
    expect(summaries.rows[0]!.entries_of_first).toBeGreaterThan(0);
    expect(summaries.rows[1]).toMatchObject({ based_on_id: summaries.rows[0]!.id, entries_of_first: 0 });
    const provenance = async (workId: string) => (await database.pool.query<{ provenance: { chatSummaryId: string } }>('SELECT provenance FROM exercise_preparations WHERE work_id=$1', [workId])).rows[0]!.provenance.chatSummaryId;
    expect(await provenance(workOne)).toBe(summaries.rows[0]!.id);
    expect(await provenance(workTwo)).toBe(summaries.rows[1]!.id);

    await environment.runCli(['erase', '--session', first]);

    for (const workId of [workOne, workTwo]) expect(await exists('SELECT 1 FROM exercise_preparations WHERE work_id=$1', [workId]), `the preparation ${workId} survives`).toBe(false);
    expect((await database.pool.query(`SELECT work_id FROM exercise_preparations WHERE work_id = ANY($1::uuid[]) AND status='admitted'`, [pool])).rowCount).toBe(pool.length);
  }, 600_000);
});

describe('FIXE13: a preparation in flight while its sources are erased', () => {
  it('never admits an item made from data erased while the generator was answering, and leaves no copy of it', async () => {
    draftFor = defaultDraft;
    const { projectId } = await approvedProject('Preparazione in volo');
    const first = await newSession(projectId);
    const a = await administered(projectId, 1);
    await answered(projectId, a, { type: 'multiple_choice', selectedOptionIds: ['o2'] });

    gate = { when: (request) => request.level === 3 && (request.seenExercises?.length ?? 0) > 0, entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), answered: Promise.withResolvers<void>() };
    const held = gate;
    const workId = await prepare(projectId, 3);
    await held.entered.promise;
    await environment.runCli(['erase', '--session', first]);
    held.release.resolve();
    await held.answered.promise;

    // The worker is done with the job (whatever it did with the answer) once pg-boss has closed it.
    await expect.poll(async () => (await database.pool.query<{ state: string }>(`SELECT state FROM pgboss.job WHERE data->>'workId' = $1 ORDER BY created_on DESC LIMIT 1`, [workId])).rows[0]?.state, { timeout: 60_000 }).toMatch(/completed|failed/);
    expect((await projectView(projectId)).exercisePreparations?.find((entry) => entry.workId === workId)?.status, 'an item made from the erased session was admitted').not.toBe('admitted');
    expect(await exists(`SELECT 1 FROM exercise_preparations WHERE work_id=$1 AND (final_item IS NOT NULL OR draft IS NOT NULL)`, [workId]), 'the preparation kept the draft or the item made from the erased data').toBe(false);
    expect(await exists('SELECT 1 FROM provider_attempts WHERE work_id=$1 OR exercise_preparation_work_id=$1', [workId]), 'the provider outputs of the preparation survive').toBe(false);
  }, 600_000);
});
