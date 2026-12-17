// FPRINT: the context the Tutor receives, pinned byte for byte as the provider receives it, for one representative course of a session:
// a node with a prerequisite edge, a «Riformula» choice, an exercise that comes back evaluated while the learner is on another node, the
// resumption with its continuity summary, and a compaction summary; and for a turn while the project is in preparation (TUTORPREP), with
// competenze confirmed and a roadmap to approve. Written before the builder moved into a pure module (`apps/web/src/lib/tutor-context.ts`)
// and unchanged after it: the move did not change a byte of what is sent. The fixtures were recorded on main (tutor-prompt-v3, the
// context built inline in `tutor-conversation.ts`) and the merged builder sends the same bytes. TAUGHT added the exercises of each target
// of the node (`exercises`): the fixtures were recorded again, with coverage read from the facts (the explanations declare `t1`). TUTORCTX
// replaced the connected nodes with the map of the roadmap (`mappa`: every node, the targets of the node and of its neighbours, how to open
// each target of the node) and added the targets due for review to the resumption: the fixtures were recorded again. LEARNQA added the
// count of the Tutor's messages since the last graded exercise or change of node (`messaggiSenzaProva`: 1 after the first explanation, 0
// at the resumption that follows the exercise): the two study fixtures were recorded again.
// Seam: API, with a controlled OpenAI-compatible provider that records the requests. The clock is fixed, so the dates in the context are
// too; the identifiers are random, so they are numbered in order of first appearance.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const ORIGINAL = 'Una LEFT JOIN conserva tutte le righe della tabella di sinistra.';
const performanceId = crypto.randomUUID();
const poolItem = {
  itemId: 'fprint-item', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
};
interface Call { name: string; args: object }
const explain = (message: string): Call => ({ name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message }, targetIds: ['t1'] } });

let environment: TestEnvironment;
let server: Server;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
const tutorScript: Call[] = [];
const tutorRequests: string[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

/**
 * The context bytes of a Tutor request, as sent (between the delimiters of `runTutorAgent`), with its identifiers numbered and the options of
 * the administered item in the pool's order: the administration shuffles them at random (`shuffleItem`, packages/db/src/exercise-administration.ts).
 */
function contextBytes(body: string): string {
  const messages = (JSON.parse(body) as { messages: { role: string; content: string | { text?: string }[] }[] }).messages;
  const user = messages.find((message) => message.role === 'user')!;
  const text = typeof user.content === 'string' ? user.content : user.content.map((part) => part.text ?? '').join('');
  const ids = new Map<string, string>();
  return text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n'))
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, (id) => {
      if (!ids.has(id.toLowerCase())) ids.set(id.toLowerCase(), `<id-${ids.size + 1}>`);
      return ids.get(id.toLowerCase())!;
    })
    .replaceAll('{"id":"o2","text":"INNER JOIN","correct":false},{"id":"o1","text":"LEFT JOIN","correct":true}', '{"id":"o1","text":"LEFT JOIN","correct":true},{"id":"o2","text":"INNER JOIN","correct":false}')
    .replaceAll('{"id":"o2","text":"INNER JOIN"},{"id":"o1","text":"LEFT JOIN"}', '{"id":"o1","text":"LEFT JOIN"},{"id":"o2","text":"INNER JOIN"}');
}

async function conversation(projectId: string) {
  return (await client.getProject(projectId)).conversation!;
}

async function settled(projectId: string): Promise<void> {
  await expect.poll(async () => (await database.pool.query("SELECT 1 FROM tutor_turns WHERE project_id=$1 AND status IN ('accepted', 'running')", [projectId])).rowCount, { timeout: 120_000 }).toBe(0);
  await expect.poll(async () => (await conversation(projectId)).status, { timeout: 120_000 }).toBe('idle');
}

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
      // «indici» needs «joins»: on «joins» the map gives its targets too. «subquery» stands alone, to move to and back.
      if (name === 'propose_roadmap') output = {
        version: '1',
        concepts: [
          { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
          { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] },
          { id: 'indici', title: 'Indici', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
        ],
        targets: [
          { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
          { id: 't2', conceptId: 'subquery', revision: '1', statement: 'Spiegare una subquery', requiredLevel: 2 },
          { id: 't3', conceptId: 'indici', revision: '1', statement: 'Scegliere un indice', requiredLevel: 2 },
        ],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery', 'indici'] }],
      };
      else if (input.model === 'summary') output = { summary: 'Abbiamo confrontato LEFT e INNER JOIN.' };
      else if (input.model === 'tutor') {
        tutorRequests.push(body);
        const next = tutorScript.shift() ?? explain('Spiegazione di riserva.');
        name = next.name;
        output = next.args;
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

  environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => NOW }, compactionThresholdEntries: 4, coverage: 'recorded' });
  database = createDatabase(environment.databaseUrl);
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fprint@example.test', password: 'a-long-fprint-password', birthYear: 1990 });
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
  server?.closeAllConnections();
  if (server?.listening) { const closed = once(server, 'close'); server.close(); await closed; }
}, 60_000);

describe('FPRINT: the Tutor context as sent', () => {
  it('sends the same context bytes for a representative session', async () => {
    const project = await client.createProject({ commandId: newCommandId(), topic: 'Impronta del contesto', goal: { expectedKnowledge: 'Join e subquery', expectedCapabilities: 'Scrivere query' } });
    const id = project.projectId;
    await expect.poll(async () => (await client.getProject(id)).status, { timeout: 120_000 }).toBe('ready');
    await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(id)).roadmap?.status, { timeout: 120_000 }).toBe('proposed');
    await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: (await client.getProject(id)).roadmap!.version });
    await expect.poll(async () => {
      const preparations = (await client.getProject(id)).exercisePreparations ?? [];
      return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
    }, { timeout: 120_000 }).toBe(true);
    const sessionId = (await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins', newChat: true })).refs.sessionId!;

    tutorScript.push(explain(ORIGINAL));
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Spiegami le join' });
    await expect.poll(async () => (await conversation(id)).entries.some((entry) => entry.text === ORIGINAL), { timeout: 120_000 }).toBe(true);
    await settled(id);

    // A «Riformula» choice: the request names it, with the text to redo and the choices of the recent window.
    const original = (await conversation(id)).entries.find((entry) => entry.text === ORIGINAL)!;
    tutorScript.push(explain('Un esempio: clienti senza ordini restano nel risultato.'));
    const rephrased = tutorRequests.length;
    await client.rephraseTutorEntry(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, entryId: original.entryId, choice: 'example' });
    await expect.poll(() => tutorRequests.length, { timeout: 120_000 }).toBeGreaterThan(rephrased);
    await settled(id);

    // An exercise, answered «Non lo so» by moving to another node: its outcome comes back to the Tutor when «joins» is resumed.
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Mettimi alla prova' });
    await expect.poll(async () => (await client.getProject(id)).exercises?.length ?? 0, { timeout: 120_000 }).toBeGreaterThan(0);
    await settled(id);
    const exercise = (await client.getProject(id)).exercises![0]!;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', dontKnowExerciseId: exercise.exerciseId, newChat: true });
    await expect.poll(async () => (await client.getExercise(id, exercise.exerciseId)).phase, { timeout: 120_000 }).toBe('evaluated');
    const resumed = tutorRequests.length;
    tutorScript.push(explain('Riprendiamo dalla prova.'));
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'joins', sessionId });
    await expect.poll(() => tutorRequests.length, { timeout: 120_000 }).toBeGreaterThan(resumed);
    await settled(id);

    const rephraseContext = contextBytes(tutorRequests[rephrased]!);
    const resumedContext = contextBytes(tutorRequests[resumed]!);
    // The blocks this course is meant to reach are there: a pinned context without them would pin less than it claims.
    for (const key of ['"mappa"', '"richiesta_riformulazione"', '"riformulazioni_recenti"', '"conversation"']) expect(rephraseContext).toContain(key);
    expect(rephraseContext).not.toContain('"connected"');
    for (const key of ['"evento"', '"ripresa"', '"riassunto_conversazione"', '"riassunto_continuita"', '"recentEvidence"']) expect(resumedContext).toContain(key);
    await expect(rephraseContext).toMatchFileSnapshot('./fixtures/FPRINT-tutor-context/rephrase.json');
    await expect(resumedContext).toMatchFileSnapshot('./fixtures/FPRINT-tutor-context/resumed.json');
  }, 400_000);

  it('sends the same context bytes for a turn in preparation', async () => {
    const project = await client.createProject({ commandId: newCommandId(), topic: 'Impronta della preparazione', goal: { expectedKnowledge: 'Join e indici', expectedCapabilities: 'Scegliere un indice' } });
    const id = project.projectId;
    await expect.poll(async () => (await client.getProject(id)).status, { timeout: 120_000 }).toBe('ready');
    // The controlled provider proposes the same roadmap for every project, with the performance `performanceId`.
    await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(id)).roadmap?.status, { timeout: 120_000 }).toBe('proposed');

    // In preparation the Tutor only explains, with the concept of the preparation: no node is open yet.
    const asked = tutorRequests.length;
    tutorScript.push({ name: 'explain', args: { conceptId: 'preparazione', intent: 'Spiegare', presentation: { message: 'Join viene prima perché Indici ne ha bisogno.' } } });
    await client.sendPreparationMessage(id, { commandId: newCommandId(), expectedActivationVersion: 0, text: 'Perché Join viene prima di Indici?' });
    await expect.poll(() => tutorRequests.length, { timeout: 120_000 }).toBeGreaterThan(asked);
    await expect.poll(async () => (await client.getProject(id)).preparation?.status, { timeout: 120_000 }).toBe('idle');

    const preparationContext = contextBytes(tutorRequests[asked]!);
    for (const key of ['"preparazione"', '"competenze"', '"roadmap"', '"passo"', '"conversation"']) expect(preparationContext).toContain(key);
    for (const key of ['"node"', '"mappa"', '"connected"']) expect(preparationContext).not.toContain(key);
    await expect(preparationContext).toMatchFileSnapshot('./fixtures/FPRINT-tutor-context/preparation.json');
  }, 400_000);
});
