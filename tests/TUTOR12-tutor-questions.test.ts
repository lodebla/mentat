// TUTOR12: the Tutor's questions and its verdicts on the learner's replies are recorded: a question solved reaches every later turn of its
// node (`domandeRisolte`), a question not solved the next turns of its chat (`domandaAperta`), also on another node; a verdict needs an
// open question the learner replied to. While the active node is not learned, the Tutor opens another node only on the learner's request,
// quoted from their message. The map gives the targets of every node, so a far node is found by its targets.
// Seam: public API with real Postgres, web and worker, a controlled HTTP provider whose Tutor requests are recorded and scripted;
// coverage read from the facts (`coverage: 'recorded'`).
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, tutorRequestContext, tutorTurnDone, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedTool = { name: string; args: object };
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content?: string | { text?: string }[] | null }[] };
type TutorCall = { message: string; context: Record<string, unknown>; body: string };

// basi (b1, b2) ← joins (t1) ← report (r1); subquery (s1) stands alone. From «basi», «report» is two steps away.
const CONCEPTS = [
  { id: 'basi', title: 'Basi di SQL', estimatedMinutes: 30, prerequisiteIds: [] },
  { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: ['basi'] },
  { id: 'report', title: 'Report', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
  { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] },
];
const TARGETS = [
  { id: 'b1', conceptId: 'basi', revision: '1', statement: 'Scrivere una SELECT con WHERE', requiredLevel: 2 },
  { id: 'b2', conceptId: 'basi', revision: '1', statement: 'Ordinare con ORDER BY', requiredLevel: 2 },
  { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una LEFT JOIN', requiredLevel: 2 },
  { id: 'r1', conceptId: 'report', revision: '1', statement: 'Comporre un report', requiredLevel: 2 },
  { id: 's1', conceptId: 'subquery', revision: '1', statement: 'Scrivere una subquery', requiredLevel: 2 },
];
const performanceId = randomUUID();
const EMAIL = 'tutor12@example.test';
const PASSWORD = 'a-long-tutor12-password';
const now = new Date('2026-12-14T10:00:00.000Z');

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
let generated = 0;
// The scripted Tutor steps, each for the requests whose turn answers the learner message `when` ('' for an opening): any other request
// explains its node without declaring a target.
const tutorScript: (ScriptedTool & { when: string })[] = [];
const tutorCalls: TutorCall[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const text = (content: string | { text?: string }[] | null | undefined) => typeof content === 'string' ? content : (content ?? []).map((part) => part.text ?? '').join('');
const explain = (conceptId: string, message: string, extra: object = {}): ScriptedTool => ({ name: 'explain', args: { conceptId, intent: 'Spiegare', presentation: { message }, ...extra } });
const ask = (conceptId: string, message: string, extra: object): ScriptedTool =>
  ({ name: 'ask', args: { conceptId, intent: 'Verificare', presentation: { message }, response: { kind: 'free_text' }, ...extra } });
const openNode = (conceptId: string, message: string, extra: object = {}): ScriptedTool => ({ name: 'open_node', args: { conceptId, message, ...extra } });

function turnMessage(context: Record<string, unknown>): string {
  if ('evento' in context) return '';
  const last = (context.conversation as { entries: { author: string; text: string }[] }).entries.at(-1);
  return last?.author === 'learner' ? last.text : '';
}

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    let name = input.tools[0]!.function.name;
    const last = text(input.messages.findLast((message) => message.role === 'user')?.content);
    const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
      ? JSON.parse(last) as { itemId?: string; targetId?: string; targetRevision?: string; level?: number; draft?: object } : {};
    let output: unknown;
    if (input.model === 'tutor') {
      const context = tutorRequestContext(body);
      const message = turnMessage(context);
      const node = (context.node as { concept: { id: string } }).concept.id;
      const index = tutorScript.findIndex((step) => step.when === message);
      const next = index >= 0 ? tutorScript.splice(index, 1)[0]! : explain(node, `Ecco un esempio su ${node}.`);
      name = next.name;
      output = next.args;
      tutorCalls.push({ message, context, body });
    } else if (name === 'propose_roadmap') {
      output = { version: '1', concepts: CONCEPTS, targets: TARGETS, performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: CONCEPTS.map(({ id }) => id) }] };
    } else if (name === 'submit_exercise_draft') {
      const targetId = preparation.targetId ?? 'b1';
      output = { item: {
        itemId: preparation.itemId ?? `tutor12-${++generated}`, knowledgeTarget: targetId, targetRevision: preparation.targetRevision ?? '1',
        memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: preparation.level ?? 2, type: 'completion',
        prompt: `Quale clausola filtra le righe? (${targetId} ${++generated})`, ordered: true,
        spaces: [{ id: 's1', acceptedAnswers: ['WHERE'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft',
      } };
    } else if (name === 'submit_solver_feedback') {
      output = { answer: 'WHERE', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
    } else {
      output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
    }
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(`data: ${JSON.stringify({ id: 'tutor12', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: {
      tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"tutor12","object":"chat.completion.chunk","created":1,"model":"tutor12","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

/** A project with the approved roadmap and its background preparations settled. */
async function approvedProject(topic: string): Promise<string> {
  const id = (await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'SQL', expectedCapabilities: 'Scrivere query' } })).projectId;
  await expect.poll(async () => (await client.getProject(id)).status, { timeout: 60_000 }).toBe('ready');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(id)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: (await client.getProject(id)).roadmap!.version! });
  await expect.poll(async () => {
    const preparations = (await client.getProject(id)).exercisePreparations ?? [];
    return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
  }, { timeout: 120_000 }).toBe(true);
  return id;
}

/** The Tutor opens the section the chat is on now; the context of that turn. */
async function openSection(id: string, sessionId: string): Promise<Record<string, unknown>> {
  const before = tutorCalls.length;
  await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: (await client.getProject(id)).focus.activationVersion });
  await expect.poll(() => tutorCalls.length, { timeout: 120_000 }).toBeGreaterThan(before);
  await tutorTurnDone(client, id);
  return tutorCalls[before]!.context;
}

async function choose(id: string, nodeId: string): Promise<string> {
  const { activationVersion } = (await client.getProject(id)).focus;
  return ((await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: activationVersion, nodeId })).refs as { sessionId: string }).sessionId;
}

/** One learner message and the Tutor's settled reply; the requests of the turn. */
async function say(id: string, sessionId: string, words: string, script: readonly ScriptedTool[] = []): Promise<TutorCall[]> {
  tutorScript.push(...script.map((step) => ({ ...step, when: words })));
  const before = tutorCalls.length;
  await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: (await client.getProject(id)).focus.activationVersion, text: words });
  await expect.poll(() => tutorCalls.slice(before).some((call) => call.message === words), { timeout: 120_000 }).toBe(true);
  await tutorTurnDone(client, id);
  return tutorCalls.slice(before);
}

const chatNode = async (id: string, sessionId: string) => (await client.getProject(id)).focus.sessions.find((session) => session.sessionId === sessionId)?.nodeId;
const tutorTexts = async (id: string) => (await client.getProject(id)).conversation!.entries.filter((entry) => entry.author === 'tutor').map((entry) => entry.text);

describe('TUTOR12: the Tutor’s questions, its stay on the node, the map of every node', () => {
  beforeAll(async () => {
    server = provider;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, coverage: 'recorded', clock: { now: () => new Date(now) } });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: EMAIL, password: PASSWORD, birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 600_000);

  afterAll(async () => {
    await environment?.close();
    if (server?.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  }, 60_000);

  it('keeps a solved question in every later turn of its node and an unsolved one in the next turns of its chat, on any node', async () => {
    const id = await approvedProject('Domande del Tutor');
    const sessionId = await choose(id, 'basi');
    const opening = await openSection(id, sessionId);
    // The map gives a node two steps away with the statements of its targets.
    expect((opening.mappa as { id: string; obiettivi?: unknown }[]).find((node) => node.id === 'report')?.obiettivi).toEqual([{ id: 'r1', enunciato: 'Comporre un report' }]);
    expect(opening).not.toHaveProperty('domandaAperta');

    const roma = 'Scrivi una SELECT che restituisca i clienti di Roma.';
    await say(id, sessionId, 'Ciao.', [ask('basi', `Prova tu. ${roma}`, { targetIds: ['b1'], question: roma })]);
    const [reply] = await say(id, sessionId, "SELECT * FROM clienti WHERE citta = 'Roma'", [explain('basi', 'Giusto.', { previousAnswer: 'correct' })]);
    expect(reply!.context.domandaAperta).toEqual({ seq: expect.any(Number), domanda: roma });
    const [after] = await say(id, sessionId, 'Va bene.');
    expect(after!.context.domandeRisolte).toEqual([{ seq: expect.any(Number), domanda: roma }]);
    expect(after!.context).not.toHaveProperty('domandaAperta');

    // A question the learner gets wrong stays open, marked wrong, and follows the chat on another node.
    const ordina = 'Ordina i clienti per nome.';
    await say(id, sessionId, 'Altro?', [ask('basi', ordina, { targetIds: ['b2'], question: ordina })]);
    await say(id, sessionId, 'ORDER BY id', [explain('basi', 'Non ancora: guarda la colonna.', { previousAnswer: 'incorrect' })]);
    await choose(id, 'subquery');
    const elsewhere = await openSection(id, sessionId);
    expect(elsewhere.domandaAperta).toEqual({ seq: expect.any(Number), domanda: ordina, nodeId: 'basi', ultimaRisposta: 'sbagliata' });
    expect(elsewhere).not.toHaveProperty('domandeRisolte');
    // Back on «basi», in a new section: the question solved there is still known.
    await say(id, sessionId, 'Torniamo alle basi?', [openNode('basi', 'Torniamo alle basi.', { learnerRequest: { quote: 'Torniamo alle basi?' } })]);
    expect(await chatNode(id, sessionId)).toBe('basi');
    const back = await openSection(id, sessionId);
    expect(back.domandeRisolte).toEqual([{ seq: expect.any(Number), domanda: roma }]);
  }, 900_000);

  it('refuses a verdict with no open question the learner replied to', async () => {
    const id = await approvedProject('Verdetto senza domanda');
    const sessionId = await choose(id, 'basi');
    await openSection(id, sessionId);
    const calls = await say(id, sessionId, 'Ciao.', [explain('basi', 'Bravo, risposta giusta.', { previousAnswer: 'correct' }), explain('basi', 'Iniziamo da WHERE.')]);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body).toContain('previousAnswer vale solo per la domanda di domandaAperta');
    expect(await tutorTexts(id)).not.toContain('Bravo, risposta giusta.');
  }, 900_000);

  it('opens another node while the active one is not learned only on the learner’s request, quoted from their message', async () => {
    const id = await approvedProject('Restare sul nodo');
    const sessionId = await choose(id, 'basi');
    await openSection(id, sessionId);
    // Not asked: refused, the Tutor stays on «basi».
    const unasked = await say(id, sessionId, 'Ho capito WHERE.', [openNode('subquery', 'Passiamo alle subquery.'), explain('basi', 'Restiamo sulle basi.')]);
    expect(unasked).toHaveLength(2);
    expect(unasked[1]!.body).toContain('Il nodo attivo non è ancora appreso');
    expect(await chatNode(id, sessionId)).toBe('basi');
    // A quote the learner never wrote is no request.
    const invented = await say(id, sessionId, 'E adesso?', [openNode('subquery', 'Passiamo alle subquery.', { learnerRequest: { quote: 'Apri le subquery' } }), explain('basi', 'Continuiamo.')]);
    expect(invented).toHaveLength(2);
    expect(await chatNode(id, sessionId)).toBe('basi');
    // Asked: the chat moves.
    await say(id, sessionId, 'Possiamo fare le subquery?', [openNode('subquery', 'Passiamo alle subquery.', { learnerRequest: { quote: 'possiamo fare le subquery' } })]);
    expect(await chatNode(id, sessionId)).toBe('subquery');
  }, 900_000);
});
