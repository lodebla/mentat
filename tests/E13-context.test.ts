// E13 public API: contextual generation is private, self-contained and fed only with verified context. What a generated exercise is
// made from is recorded as pedagogical data of the learner's project (and erased with its sources, transitively); fixed diagrams are
// checked and drawn with the item and the Reviewer reads only their textual representation.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const performanceId = crypto.randomUUID();
const PASSAGE = 'La riga di vendita si unisce al prodotto con LEFT JOIN';
const DIAGRAM_SOURCE = 'flowchart LR\n  Cliente --> Ordine';
const DIAGRAM_TEXT = 'Un cliente fa molti ordini; ogni ordine appartiene a un solo cliente.';
const SUMMARY_MARKER = 'RIASSUNTO-E13';
const TRANSCRIPT_ONLY = 'frase_solo_nella_trascrizione_71c2';

interface GeneratorRequest { itemId: string; level: number; seenExercises?: { prompt: string; options?: string[]; leftItems?: string[]; errors?: Record<string, unknown> }[]; chatSummary?: string }
interface Gate { when: (request: GeneratorRequest) => boolean; entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void>; answered: PromiseWithResolvers<void> }
type Draft = (itemId: string, level: number) => object;

let environment: TestEnvironment;
let server: Server;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
/** Scripted Tutor actions, each taken by the first Tutor request that carries its sentinel (a learner message of one project). */
const tutorSteps: { sentinel: string; step: object }[] = [];
const reviewerRequests: string[] = [];
/** Every draft request: its parsed input (the item id is the preparation's work id) and its raw body. */
const draftRequests: (GeneratorRequest & { body: string })[] = [];
const roles: string[] = [];
let gate: Gate | null = null;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const openItem = (itemId: string, level: number, artifacts: object[]): object => ({
  itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level, type: 'open_short',
  prompt: 'Guarda lo schema: perché un ordine ha un solo cliente?', artifacts,
  referenceAnswer: 'Perché ogni ordine porta la chiave del cliente che lo ha fatto.',
  evaluation: { criteria: [{ id: 'c1', text: 'Parla della chiave del cliente', measurement: 'recall' }, { id: 'c2', text: 'Dice che il cliente è uno solo', measurement: 'recall' }] },
  estimatedDurationSeconds: 60, version: 1, status: 'draft',
});
const CHOICE_PROMPT = 'Quale join conserva le righe senza corrispondenza a sinistra?';
const choiceItem = (itemId: string, level: number, extra: object = {}): object => ({
  itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level, type: 'multiple_choice',
  prompt: CHOICE_PROMPT,
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }, { id: 'o3', text: 'CROSS JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft', ...extra,
});
const diagram = { type: 'diagram', goal: 'Schema cliente-ordine', source: DIAGRAM_SOURCE, semanticSummary: DIAGRAM_TEXT };
const diagramDraft: Draft = (itemId, level) => openItem(itemId, level, [diagram]);

// Items that carry their own id in their prompt, so a copy of a derived exercise is recognizable anywhere it survives.
const base = (itemId: string, level: number, type: string) => ({ itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level, type, estimatedDurationSeconds: 45, version: 1, status: 'draft' });
const namedChoice: Draft = (itemId, level) => ({
  ...base(itemId, level, 'multiple_choice'), prompt: `Domanda ${itemId}: quale join conserva le righe senza corrispondenza?`,
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }, { id: 'o3', text: 'CROSS JOIN', correct: false }],
});
const namedOpen: Draft = (itemId, level) => ({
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
const namedDraft: Draft = (itemId, level) => level === 1 ? namedChoice(itemId, 1) : namedOpen(itemId, level);
let nextDraft: Draft = diagramDraft;

async function approvedProject(topic: string, level: 1 | 2): Promise<string> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await expect.poll(async () => (await client.getProject(id)).status, { timeout: 60_000 }).toBe('ready');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(id)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: (await client.getProject(id)).roadmap!.version });
  await expect.poll(async () => { const entries = (await client.getProject(id)).exercisePreparations ?? []; return entries.length > 0 && entries.every((entry) => entry.status !== 'pending'); }, { timeout: 90_000 }).toBe(true);
  const failedChecks = await database.pool.query('SELECT level, initial_checks FROM exercise_preparations WHERE project_id=$1 AND status=\'failed\' LIMIT 2', [id]);
  expect((await client.getProject(id)).exercisePreparations, `the background pool admitted nothing at this level: ${JSON.stringify(failedChecks.rows)}`).toContainEqual(expect.objectContaining({ status: 'admitted', level }));
  return id;
}

/** An approved project with the work ids of its initial pool. */
async function approvedPool(topic: string): Promise<{ projectId: string; pool: string[] }> {
  const projectId = await approvedProject(topic, 1);
  const admitted = (await client.getProject(projectId)).exercisePreparations!.filter((entry) => entry.status === 'admitted');
  return { projectId, pool: admitted.map((entry) => entry.workId) };
}

async function prepared(projectId: string, level: 1 | 2): Promise<{ workId: string; status: string; failure?: string }> {
  const preparation = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level });
  const find = async () => (await client.getProject(projectId)).exercisePreparations?.find((entry) => entry.workId === preparation.workId);
  await expect.poll(async () => (await find())?.status, { timeout: 90_000 }).not.toBe('pending');
  return (await find())! as { workId: string; status: string; failure?: string };
}

/** The Tutor administers an exercise in answer to a learner message that names the project; returns the new exercise. */
async function administer(projectId: string, sessionId: string): Promise<string> {
  const known = new Set(((await client.getProject(projectId)).exercises ?? []).map(({ exerciseId }) => exerciseId));
  const text = `Proponimi una prova (${projectId}).`;
  tutorSteps.push({ sentinel: text, step: { name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } } });
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
  await expect.poll(async () => ((await client.getProject(projectId)).exercises ?? []).some(({ exerciseId }) => !known.has(exerciseId)), { timeout: 90_000 }).toBe(true);
  return (await client.getProject(projectId)).exercises!.find(({ exerciseId }) => !known.has(exerciseId))!.exerciseId;
}

async function newSession(projectId: string): Promise<string> {
  const version = (await client.getProject(projectId)).focus?.activationVersion ?? 0;
  const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: version, nodeId: 'joins', newChat: true });
  return activation.refs.sessionId!;
}

type Response = { type: 'multiple_choice'; selectedOptionIds: string[] } | { type: 'open_short'; text: string } | { type: 'matching'; pairs: { leftId: string; rightId: string }[] } | { type: 'completion'; answers: { spaceId: string; value: string }[] };
async function answered(projectId: string, exerciseId: string, response: Response): Promise<void> {
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response } });
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 90_000 }).toBe('evaluated');
}

async function prepare(projectId: string, level: 1 | 2 | 3): Promise<string> {
  return (await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level })).workId!;
}
async function admittedPreparation(projectId: string, workId: string): Promise<void> {
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.find((entry) => entry.workId === workId)?.status, { timeout: 90_000 }).toBe('admitted');
}

async function sayInSession(projectId: string, sessionId: string, text: string): Promise<void> {
  const before = (await client.getProject(projectId)).conversation?.entries.length ?? 0;
  const version = (await client.getProject(projectId)).focus!.activationVersion;
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text });
  await expect.poll(async () => { const view = await client.getProject(projectId); return view.conversation?.sessionId === sessionId && (view.conversation.entries.length ?? 0) >= before + 2 && view.conversation.status === 'idle'; }, { timeout: 90_000 }).toBe(true);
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
      roles.push(input.model);
      const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
      const request_ = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as GeneratorRequest & { draft?: object } : {} as GeneratorRequest & { draft?: object };
      let output: unknown;
      if (name === 'propose_roadmap') output = {
        version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      };
      else if (input.model === 'summary') output = { summary: `Lavora in un negozio e preferisce esempi di vendita. ${SUMMARY_MARKER}` };
      else if (input.model === 'tutor') {
        const index = tutorSteps.findIndex(({ sentinel }) => body.includes(sentinel));
        const next = index >= 0 ? tutorSteps.splice(index, 1)[0]!.step : { name: 'ask', args: { conceptId: 'joins', intent: 'Capire il contesto', presentation: { message: 'Dove usi le join?' }, response: { kind: 'free_text' } } };
        name = (next as { name: string }).name;
        output = (next as { args: object }).args;
      }
      else if (name === 'submit_exercise_draft') {
        draftRequests.push({ ...request_, body });
        const held = gate && gate.when(request_) ? gate : null;
        if (held) { gate = null; held.entered.resolve(); await held.release.promise; }
        output = { item: nextDraft(request_.itemId, request_.level) };
        response.once('close', () => held?.answered.resolve());
      }
      else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      else if (name === 'submit_verdict') { reviewerRequests.push(body); output = { criteria: [{ id: 'c1', met: false, quote: null }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] }; }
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
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e13-context@example.test', password: 'a-long-e13-context-password', birthYear: 1990 });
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

describe('E13: fixed diagrams are checked and drawn with the item, and the Reviewer reads their text', () => {
  it('admits a checked diagram, shows the learner the drawing and sends the Reviewer only its textual representation; a broken, missing or interactive one is refused', async () => {
    // Level 1 is a closed question; the diagram comes with the open questions of level 2.
    nextDraft = (itemId, level) => level === 1 ? choiceItem(itemId, 1) : diagramDraft(itemId, level);
    const projectId = await approvedProject('Diagrammi degli esercizi', 2);
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins', newChat: true });
    const sessionId = activation.refs.sessionId!;
    // The learner passes level 1 first: the Tutor's next exercise is at level 2.
    const recognition = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    await answered(projectId, recognition, { type: 'multiple_choice', selectedOptionIds: ['o1'] });

    const exerciseId = await administer(projectId, sessionId);
    const view = await client.getExercise(projectId, exerciseId);
    const shown = view.item!.artifacts![0]!;
    expect(shown).toMatchObject({ type: 'diagram', goal: 'Schema cliente-ordine', semanticSummary: DIAGRAM_TEXT });
    expect(shown.svg).toMatch(/^<svg/);
    expect(JSON.stringify(view)).not.toContain('Cliente --> Ordine');

    const reviewerBefore = reviewerRequests.length;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: 'Non lo so bene.' } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 90_000 }).toBe('evaluated');
    const reviewed = reviewerRequests.slice(reviewerBefore);
    expect(reviewed).toHaveLength(1);
    expect(reviewed[0]).toContain(DIAGRAM_TEXT);
    expect(reviewed[0]).toContain('Cliente --> Ordine');
    expect(reviewed[0]).not.toContain('<svg');
    // The artifact generator is not even configured: nothing was generated again for the evaluation.
    expect(roles).not.toContain('artifact');

    for (const [label, artifacts] of [
      ['a source that is not a diagram', [{ ...diagram, source: 'questo non è un diagramma' }]],
      ['a diagram without source', [{ type: 'diagram', goal: 'Schema', semanticSummary: DIAGRAM_TEXT }]],
      ['an interactive chart', [{ type: 'interactive_chart', goal: 'Grafico', source: '{}', semanticSummary: DIAGRAM_TEXT }]],
    ] as const) {
      nextDraft = (itemId, level) => openItem(itemId, level, [...artifacts]);
      expect(await prepared(projectId, 2), label).toMatchObject({ status: 'failed', failure: 'invalid_draft' });
    }
    nextDraft = (itemId, level) => openItem(itemId, level, [{ type: 'text', goal: 'Tabella clienti: 1, Anna.' }]);
    expect(await prepared(projectId, 2)).toMatchObject({ status: 'admitted' });
  }, 400_000);
});

describe('E13: provenance is pedagogical data and goes with its sources', () => {
  it('feeds the generator the seen exercise, the error, the chat summary and verified passages, records what the item was made from, and erasing the session removes the items made from its summary, errors and attachments', async () => {
    nextDraft = (itemId, level) => choiceItem(itemId, level);
    const projectId = await approvedProject('Provenienza', 1);
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins', newChat: true });
    const sessionId = activation.refs.sessionId!;
    await client.sendTutorMessage(projectId, {
      commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: `Lavoro in un negozio, ${TRANSCRIPT_ONLY}.`,
      attachments: [{ name: 'vendite.md', contentBase64: Buffer.from(`# Vendite\n${PASSAGE}\nNote varie\n`).toString('base64') }],
    });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.length ?? 0, { timeout: 90_000 }).toBeGreaterThanOrEqual(2);
    const attachment = (await client.getProject(projectId)).attachments![0]!;

    // A seen exercise answered wrongly: the error is the learner's, the generator must know it.
    const exerciseId = await administer(projectId, sessionId);
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o2'] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 90_000 }).toBe('evaluated');

    const poolBefore = await database.pool.query<{ work_id: string; final_item: unknown }>(`SELECT work_id, final_item FROM exercise_preparations WHERE project_id=$1 AND status='admitted' ORDER BY work_id`, [projectId]);
    // A contextual item citing the pertinent attachment passage with a verified reference is admitted.
    nextDraft = (itemId, level) => choiceItem(itemId, level, { prompt: `Nel tuo negozio: ${PASSAGE}. Quale join usi?`, codeRefs: [{ path: attachment.logicalPath, startLine: 2, endLine: 2 }] });
    const contextual = await prepared(projectId, 1);
    expect(contextual).toMatchObject({ status: 'admitted' });
    // The generator got the seen exercise, the wrong choice, the chat summary and the passage, never the transcript nor a history tool.
    const sent = draftRequests.find((entry) => entry.itemId === contextual.workId)!.body;
    expect(sent).toContain(CHOICE_PROMPT);
    expect(sent).toContain('INNER JOIN');
    expect(sent).toContain(SUMMARY_MARKER);
    expect(sent).toContain(PASSAGE);
    expect(sent).not.toContain(TRANSCRIPT_ONLY);
    const sentTools: { tools: { function: { name: string } }[] } = JSON.parse(sent);
    expect(sentTools.tools.some((tool) => /session|conversation|history|messag/i.test(tool.function.name))).toBe(false);
    // New information never rewrites an item already in the pool.
    const poolAfter = await database.pool.query<{ work_id: string; final_item: unknown }>(`SELECT work_id, final_item FROM exercise_preparations WHERE project_id=$1 AND work_id = ANY($2::uuid[]) ORDER BY work_id`, [projectId, poolBefore.rows.map((row) => row.work_id)]);
    expect(poolAfter.rows).toEqual(poolBefore.rows);
    const rows = await database.pool.query<{ provenance: Record<string, unknown>; account_id: string }>(
      `SELECT p.provenance, r.account_id FROM exercise_preparations p JOIN projects r ON r.id=p.project_id WHERE p.project_id=$1 AND p.status='admitted' AND p.provenance->'citedAttachmentIds' <> '[]'::jsonb`, [projectId]);
    expect(rows.rows).toHaveLength(1);
    const { provenance } = rows.rows[0]!;
    expect(provenance).toMatchObject({
      version: 1, ownerAccountId: rows.rows[0]!.account_id, private: true, citedAttachmentIds: [attachment.attachmentId],
      offeredPassages: [{ attachmentId: attachment.attachmentId, path: attachment.logicalPath, startLine: 2, endLine: 2 }],
    });
    expect(provenance.privateReasons).toEqual(expect.arrayContaining(['chat_summary', 'attachments']));
    expect(provenance.chatSummaryId).toEqual(expect.any(String));
    expect(provenance.seenExerciseIds).toEqual([exerciseId]);
    expect(provenance.evidenceIds).toHaveLength(1);
    // Identifiers and line ranges only: never the text of the sources.
    expect(JSON.stringify(provenance)).not.toContain(PASSAGE);
    expect(JSON.stringify(provenance)).not.toContain('Lavora in un negozio');

    await environment.runCli(['erase', '--session', sessionId]);
    // What was made before the session, from nothing of it, stays; everything that names the erased session's data is gone.
    const remaining = await database.pool.query<{ provenance: Record<string, unknown> }>('SELECT provenance FROM exercise_preparations WHERE project_id=$1 AND provenance IS NOT NULL', [projectId]);
    for (const { provenance: left } of remaining.rows) expect(left).toMatchObject({ chatSummaryId: null, citedAttachmentIds: [], seenExerciseIds: [], evidenceIds: [], offeredPassages: [] });
    expect((await database.pool.query('SELECT 1 FROM exercise_administrations WHERE project_id=$1', [projectId])).rowCount).toBe(0);
    expect((await database.pool.query('SELECT 1 FROM project_attachments WHERE project_id=$1', [projectId])).rowCount).toBe(0);
    // A reference to a passage that does not exist in an active source is refused: the item is not admitted.
    nextDraft = (itemId, level) => choiceItem(itemId, level, { prompt: 'Nel negozio inventato: quale join usi?', codeRefs: [{ path: 'allegati/inesistente.md', startLine: 1, endLine: 1 }] });
    expect((await prepared(projectId, 1)).status).not.toBe('admitted');
    nextDraft = (itemId, level) => choiceItem(itemId, level);
    const second = await approvedProject('Provenienza e progetto', 1);
    expect((await database.pool.query('SELECT 1 FROM exercise_preparations WHERE project_id=$1 AND provenance IS NOT NULL', [second])).rowCount).toBeGreaterThan(0);
    await environment.runCli(['erase', '--project', second]);
    expect((await database.pool.query('SELECT 1 FROM exercise_preparations WHERE project_id=$1', [second])).rowCount).toBe(0);
  }, 500_000);
});

describe('E13: a personal item stays the learner’s', () => {
  it('another account cannot read the item, the answer or the outcome, and the item never enters another account’s pool', async () => {
    nextDraft = (itemId, level) => choiceItem(itemId, level, { prompt: 'Nel tuo ristorante: quale join conserva gli ordini senza cliente?' });
    const projectId = await approvedProject('Privato', 1);
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins', newChat: true });
    const exerciseId = await administer(projectId, activation.refs.sessionId!);
    await answered(projectId, exerciseId, { type: 'multiple_choice', selectedOptionIds: ['o1'] });

    const other = await client.createAccount({ email: 'e13-other@example.test', password: 'a-long-e13-other-password', birthYear: 1995 });
    const login = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: other.email, password: 'a-long-e13-other-password' }) });
    expect(login.status).toBe(200);
    const otherCookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    for (const route of [`/api/projects/${projectId}`, `/api/projects/${projectId}/exercises/${exerciseId}`, `/api/projects/${projectId}/events/history`]) {
      const response = await fetch(`${environment.baseUrl}${route}`, { headers: { cookie: otherCookie } });
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain('Nel tuo ristorante');
    }
    const otherClient = new MentatClient({ baseUrl: environment.baseUrl!, fetch: (input, init = {}) => { const headers = new Headers(init.headers); headers.set('cookie', otherCookie); return fetch(input, { ...init, headers }); } });
    for (const disclosure of await otherClient.getProviderDisclosures()) await otherClient.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    const otherProject = await otherClient.createProject({ commandId: newCommandId(), topic: 'Altro learner', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    await expect.poll(async () => (await otherClient.getProject(otherProject.projectId)).status, { timeout: 60_000 }).toBe('ready');
    expect(JSON.stringify(await otherClient.getProject(otherProject.projectId))).not.toContain('Nel tuo ristorante');
  }, 400_000);
});

describe('FIXE13: what the generator learns of the learner’s errors', () => {
  it('receives the elements and the wrong choices of a matching and of a completion exercise as text, not only their outcome', async () => {
    nextDraft = (itemId, level) => level === 1 ? matchingItem(itemId, 1) : completionItem(itemId, 2);
    const { projectId } = await approvedPool('Errori di associazioni e completamenti');
    await newSession(projectId);
    const matching = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    const matchingItemId = (await client.getExercise(projectId, matching)).item!.itemId;
    await answered(projectId, matching, { type: 'matching', pairs: [{ leftId: 'l1', rightId: 'r2' }, { leftId: 'l2', rightId: 'r1' }, { leftId: 'l3', rightId: 'r3' }] });
    // A right matching passes level 1: the next exercise is the completion of level 2.
    const right = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    await answered(projectId, right, { type: 'matching', pairs: [{ leftId: 'l1', rightId: 'r1' }, { leftId: 'l2', rightId: 'r2' }, { leftId: 'l3', rightId: 'r3' }] });
    const completion = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    expect((await client.getExercise(projectId, completion)).item).toMatchObject({ level: 2, type: 'completion' });
    await answered(projectId, completion, { type: 'completion', answers: [{ spaceId: 's1', value: 'centro' }, { spaceId: 's2', value: 'destra' }] });

    const workId = await prepare(projectId, 1);
    await expect.poll(() => draftRequests.find((entry) => entry.itemId === workId), { timeout: 90_000 }).toBeDefined();
    const seen = draftRequests.find((entry) => entry.itemId === workId)!.seenExercises!;
    const matchingEntry = seen.find((entry) => entry.prompt.includes(matchingItemId))!;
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
  // A (first session) → B (made from A's errors, shown and answered in the second session) → C (made from B); D (independent, second session).
  type Scenario = { projectId: string; pool: string[]; first: string; a: string; b: string; c: string; d: string; workB: string; workC: string; evidenceA: string; evidenceB: string; evidenceD: string };
  // Built once, by the first test that needs it (`expect.poll` only works inside a test).
  let built: Promise<Scenario> | undefined;
  const evidenceOf = async (exerciseId: string) => (await database.pool.query<{ id: string }>('SELECT id FROM exercise_evidences WHERE exercise_id=$1', [exerciseId])).rows[0]!.id;
  const administered = (projectId: string) => administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });

  const build = async (): Promise<Scenario> => {
    nextDraft = namedDraft;
    const { projectId, pool } = await approvedPool('Cancellazione dei derivati');
    const first = await newSession(projectId);
    const a = await administered(projectId);
    await answered(projectId, a, { type: 'multiple_choice', selectedOptionIds: ['o2'] });
    // B is made from A's errors, at level 2.
    const workB = await prepare(projectId, 2);
    await admittedPreparation(projectId, workB);
    expect((await database.pool.query<{ provenance: { seenExerciseIds: string[] } }>('SELECT provenance FROM exercise_preparations WHERE work_id=$1', [workB])).rows[0]!.provenance.seenExerciseIds).toEqual([a]);
    await newSession(projectId);
    // An exercise of the second session that comes from the pool, with nothing of the first session behind it: passed, so the next one is at level 2.
    const d = await administered(projectId);
    await answered(projectId, d, { type: 'multiple_choice', selectedOptionIds: ['o1'] });
    // The level 2 items of the initial pool leave the selection (a retirement is a fact the selection honours): B is the one shown.
    await database.pool.query(
      `INSERT INTO exercise_item_retirements (project_id, item_id, work_id, reason, note, target_id, target_revision, level, retired_at)
       SELECT project_id, item_id, work_id, 'manual', 'test', target_id, target_revision, level, now() FROM exercise_preparations
       WHERE project_id=$1 AND status='admitted' AND level=2 AND work_id = ANY($2::uuid[])`, [projectId, pool]);
    const b = await administered(projectId);
    expect((await client.getExercise(projectId, b)).item!.prompt).toContain(workB);
    await answered(projectId, b, { type: 'open_short', text: 'Risposta riservata di B.' });
    const evidenceB = await evidenceOf(b);
    // C is made from B. A left the twelve exercises the generator is told about, so C names only B (and B's evidence).
    const workC = await prepare(projectId, 2);
    await admittedPreparation(projectId, workC);
    await database.pool.query(`UPDATE exercise_preparations SET provenance = provenance || jsonb_build_object('seenExerciseIds', to_jsonb(ARRAY[$2::text]), 'evidenceIds', to_jsonb(ARRAY[$3::text])) WHERE work_id=$1`, [workC, b, evidenceB]);
    const c = await administered(projectId);
    expect((await client.getExercise(projectId, c)).item!.prompt).toContain(workC);
    await answered(projectId, c, { type: 'open_short', text: 'Risposta riservata di C.' });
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
    expect(await historyText(scenario.projectId)).toContain(scenario.d);
  }, 600_000);

  it('serves every page of the public history with no copy of the derived exercises, their answers or their events in the second session', async () => {
    const scenario = await erased();
    const history = await historyText(scenario.projectId);
    for (const text of ['Risposta riservata di B.', 'Risposta riservata di C.', scenario.workB, scenario.workC, scenario.a, scenario.b, scenario.c, scenario.evidenceA, scenario.evidenceB]) expect(history, `the history still holds ${text}`).not.toContain(text);
  }, 600_000);
});

describe('FIXE13: the chain of incremental chat summaries', () => {
  it('removes an item made from a later summary that extends one built from the erased session', async () => {
    nextDraft = namedDraft;
    const { projectId, pool } = await approvedPool('Catena dei riassunti');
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
    nextDraft = namedDraft;
    const { projectId } = await approvedPool('Preparazione in volo');
    const first = await newSession(projectId);
    const a = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    await answered(projectId, a, { type: 'multiple_choice', selectedOptionIds: ['o2'] });

    gate = { when: (request) => request.level === 3 && (request.seenExercises?.length ?? 0) > 0, entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), answered: Promise.withResolvers<void>() };
    const held = gate;
    const workId = await prepare(projectId, 3);
    await held.entered.promise;
    await environment.runCli(['erase', '--session', first]);
    held.release.resolve();
    await held.answered.promise;

    // The worker is done with the job (whatever it did with the answer) once pg-boss has closed it.
    await expect.poll(async () => (await database.pool.query<{ state: string }>(`SELECT state FROM pgboss.job WHERE data->>'workId' = $1 ORDER BY created_on DESC LIMIT 1`, [workId])).rows[0]?.state, { timeout: 90_000 }).toMatch(/completed|failed/);
    expect((await client.getProject(projectId)).exercisePreparations?.find((entry) => entry.workId === workId)?.status, 'an item made from the erased session was admitted').not.toBe('admitted');
    expect(await exists(`SELECT 1 FROM exercise_preparations WHERE work_id=$1 AND (final_item IS NOT NULL OR draft IS NOT NULL)`, [workId]), 'the preparation kept the draft or the item made from the erased data').toBe(false);
    expect(await exists('SELECT 1 FROM provider_attempts WHERE work_id=$1 OR exercise_preparation_work_id=$1', [workId]), 'the provider outputs of the preparation survive').toBe(false);
  }, 600_000);
});
