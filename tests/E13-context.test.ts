// E13 public API: what a generated exercise is made from is recorded as pedagogical data of the learner's project (and erased with its
// sources); fixed diagrams are checked and drawn with the item and the Reviewer reads only their textual representation.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const performanceId = crypto.randomUUID();
const PASSAGE = 'La riga di vendita si unisce al prodotto con LEFT JOIN';
const DIAGRAM_SOURCE = 'flowchart LR\n  Cliente --> Ordine';
const DIAGRAM_TEXT = 'Un cliente fa molti ordini; ogni ordine appartiene a un solo cliente.';

let environment: TestEnvironment;
let server: Server;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
const tutorScript: object[] = [];
const reviewerRequests: string[] = [];
const roles: string[] = [];
type Draft = (itemId: string, level: number) => object;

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
const choiceItem = (itemId: string, level: number, extra: object = {}): object => ({
  itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level, type: 'multiple_choice',
  prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }, { id: 'o3', text: 'CROSS JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft', ...extra,
});
const diagram = { type: 'diagram', goal: 'Schema cliente-ordine', source: DIAGRAM_SOURCE, semanticSummary: DIAGRAM_TEXT };
let nextDraft: Draft = (itemId, level) => openItem(itemId, level, [diagram]);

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

async function prepared(projectId: string, level: 1 | 2): Promise<{ status: string; failure?: string }> {
  const preparation = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level });
  const find = async () => (await client.getProject(projectId)).exercisePreparations?.find((entry) => entry.workId === preparation.workId);
  await expect.poll(async () => (await find())?.status, { timeout: 90_000 }).not.toBe('pending');
  return (await find())! as { status: string; failure?: string };
}

async function administer(projectId: string, sessionId: string, level: number): Promise<string> {
  tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Proponimi una prova.' });
  await expect.poll(async () => (await client.getProject(projectId)).exercises?.length ?? 0, { timeout: 60_000 }).toBeGreaterThan(0);
  return (await client.getProject(projectId)).exercises![0]!.exerciseId;
}

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      let name = input.tools[0]!.function.name;
      roles.push(input.model);
      const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
      const request_ = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; level?: number; draft?: object } : {};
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
      else if (name === 'submit_exercise_draft') output = { item: nextDraft(request_.itemId!, request_.level!) };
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
  await database?.pool.end();
  await environment?.close();
  if (server) { const closed = once(server, 'close'); server.close(); await closed; }
}, 60_000);

describe('E13: fixed diagrams are checked and drawn with the item, and the Reviewer reads their text', () => {
  it('admits a checked diagram, shows the learner the drawing and sends the Reviewer only its textual representation; a broken, missing or interactive one is refused', async () => {
    const projectId = await approvedProject('Diagrammi degli esercizi', 2);
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const sessionId = activation.refs.sessionId!;

    const exerciseId = await administer(projectId, sessionId, 2);
    const view = await client.getExercise(projectId, exerciseId);
    const shown = view.item!.artifacts![0]!;
    expect(shown).toMatchObject({ type: 'diagram', goal: 'Schema cliente-ordine', semanticSummary: DIAGRAM_TEXT });
    expect(shown.svg).toMatch(/^<svg/);
    expect(JSON.stringify(view)).not.toContain('Cliente --> Ordine');

    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: 'Non lo so bene.' } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    expect(reviewerRequests).toHaveLength(1);
    expect(reviewerRequests[0]).toContain(DIAGRAM_TEXT);
    expect(reviewerRequests[0]).toContain('Cliente --> Ordine');
    expect(reviewerRequests[0]).not.toContain('<svg');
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
    nextDraft = (itemId, level) => openItem(itemId, level, [diagram]);
  }, 400_000);
});

describe('E13: provenance is pedagogical data and goes with its sources', () => {
  it('records what the item was made from, and erasing the session removes the items made from its summary, errors and attachments', async () => {
    nextDraft = (itemId, level) => choiceItem(itemId, level);
    const projectId = await approvedProject('Provenienza', 1);
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const sessionId = activation.refs.sessionId!;
    await client.sendTutorMessage(projectId, {
      commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Lavoro in un negozio.',
      attachments: [{ name: 'vendite.md', contentBase64: Buffer.from(`# Vendite\n${PASSAGE}\nNote varie\n`).toString('base64') }],
    });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.length ?? 0, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
    const attachment = (await client.getProject(projectId)).attachments![0]!;

    const exerciseId = await administer(projectId, sessionId, 1);
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o2'] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');

    const poolBefore = await database.pool.query<{ work_id: string; final_item: unknown }>(`SELECT work_id, final_item FROM exercise_preparations WHERE project_id=$1 AND status='admitted' ORDER BY work_id`, [projectId]);
    nextDraft = (itemId, level) => choiceItem(itemId, level, { prompt: `Nel tuo negozio: ${PASSAGE}. Quale join usi?`, codeRefs: [{ path: attachment.logicalPath, startLine: 2, endLine: 2 }] });
    const contextual = await prepared(projectId, 1);
    expect(contextual).toMatchObject({ status: 'admitted' });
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
    nextDraft = (itemId, level) => choiceItem(itemId, level);
    const second = await approvedProject('Provenienza e progetto', 1);
    expect((await database.pool.query('SELECT 1 FROM exercise_preparations WHERE project_id=$1 AND provenance IS NOT NULL', [second])).rowCount).toBeGreaterThan(0);
    await environment.runCli(['erase', '--project', second]);
    expect((await database.pool.query('SELECT 1 FROM exercise_preparations WHERE project_id=$1', [second])).rowCount).toBe(0);
  }, 500_000);
});
