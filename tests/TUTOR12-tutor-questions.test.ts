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
import { EXERCISE_REQUEST_MESSAGE } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, seedStudyPass, tutorRequestContext, tutorTurnDone, type TestEnvironment } from '../packages/testing/src/index';

// `hold`: the provider answers that request once the promise resolves, so that a turn stays running while the learner writes.
type ScriptedTool = { name: string; args: object; hold?: Promise<void> };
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
  request.on('end', async () => {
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
      if (next.hold) await next.hold;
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
async function say(id: string, sessionId: string, words: string, script: readonly ScriptedTool[] = [], reply: { replyToEntryId?: string; selectedOption?: true } = {}): Promise<TutorCall[]> {
  tutorScript.push(...script.map((step) => ({ ...step, when: words })));
  const before = tutorCalls.length;
  await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: (await client.getProject(id)).focus.activationVersion, text: words, ...reply });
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
    // D27 on the panel: the question declares b1, which is covered only once the learner replied.
    expect((await client.getProject(id)).coveredTargets ?? []).not.toContain('b1');
    const [reply] = await say(id, sessionId, "SELECT * FROM clienti WHERE citta = 'Roma'", [explain('basi', 'Giusto.', { previousAnswer: 'correct' })]);
    expect(reply!.context.domandaAperta).toEqual({ seq: expect.any(Number), domanda: roma, rispostaOra: true });
    expect((await client.getProject(id)).coveredTargets).toContain('b1');
    const [after] = await say(id, sessionId, 'Va bene.');
    expect(after!.context.domandeRisolte).toEqual([{ seq: expect.any(Number), domanda: roma }]);
    expect(after!.context).not.toHaveProperty('domandaAperta');

    // A question the learner gets wrong stays open, marked wrong, and follows the chat on another node.
    const ordina = 'Ordina i clienti per nome.';
    await say(id, sessionId, 'Altro?', [ask('basi', ordina, { targetIds: ['b2'], question: ordina })]);
    await say(id, sessionId, 'ORDER BY id', [explain('basi', 'Non ancora: guarda la colonna.', { previousAnswer: 'incorrect' })]);
    await choose(id, 'subquery');
    // The wrong answer, taken by the turn that judged it, allows no verdict in the opening of the next section, which takes no message.
    tutorScript.push({ ...explain('subquery', 'Adesso la tua risposta è giusta.', { previousAnswer: 'correct' }), when: '' });
    const opened = tutorCalls.length;
    const elsewhere = await openSection(id, sessionId);
    expect(tutorCalls.length - opened).toBe(2);
    expect(await tutorTexts(id)).not.toContain('Adesso la tua risposta è giusta.');
    expect(elsewhere.domandaAperta).toEqual({ seq: expect.any(Number), domanda: ordina, nodeId: 'basi', ultimaRisposta: 'sbagliata' });
    expect(elsewhere).not.toHaveProperty('domandeRisolte');
    // Back on «basi», in a new section: the question solved there is still known.
    await say(id, sessionId, 'Torniamo alle basi?', [openNode('basi', 'Torniamo alle basi.', { learnerRequest: { quote: 'Torniamo alle basi?' } })]);
    expect(await chatNode(id, sessionId)).toBe('basi');
    const back = await openSection(id, sessionId);
    expect(back.domandeRisolte).toEqual([{ seq: expect.any(Number), domanda: roma }]);
  }, 900_000);

  it('refuses a verdict with no reply in the turn, and gives it to the question the learner replies to, also an older one on another node', async () => {
    const id = await approvedProject('Verdetto senza domanda');
    const sessionId = await choose(id, 'basi');
    await openSection(id, sessionId);
    const calls = await say(id, sessionId, 'Ciao.', [explain('basi', 'Bravo, risposta giusta.', { previousAnswer: 'correct' }), explain('basi', 'Iniziamo da WHERE.')]);
    expect(calls).toHaveLength(2);
    expect(await tutorTexts(id)).not.toContain('Bravo, risposta giusta.');

    // A question on «basi», left open by a move to «subquery», where the Tutor asks another one.
    const roma = 'Scrivi una SELECT che restituisca i clienti di Roma.';
    const conta = 'Scrivi una subquery che conti gli ordini di ogni cliente.';
    await say(id, sessionId, 'Partiamo.', [ask('basi', roma, { targetIds: ['b1'], question: roma })]);
    await choose(id, 'subquery');
    await openSection(id, sessionId);
    await say(id, sessionId, 'Ok.', [ask('subquery', conta, { targetIds: ['s1'], question: conta })]);
    // «Rispondi» on the older question: the verdict goes to it, not to the latest question of the chat.
    const older = (await client.getProject(id)).conversation!.entries.find((entry) => entry.text === roma)!;
    const [reply] = await say(id, sessionId, "SELECT * FROM clienti WHERE citta = 'Roma'", [explain('subquery', 'Giusto. Torniamo alla subquery.', { previousAnswer: 'correct' })],
      { replyToEntryId: older.entryId });
    expect(reply!.context.domandaAperta).toEqual({ seq: older.seq, domanda: roma, nodeId: 'basi', rispostaOra: true });
    expect((await client.getProject(id)).conversation!.entries.at(-1)?.feedbackNodeId).toBe('basi');
    expect((await client.getProject(id)).coveredTargets).toEqual([]);
    const [after] = await say(id, sessionId, 'SELECT COUNT(*) FROM ordini WHERE cliente_id = clienti.id', [explain('subquery', 'Quasi: manca il raggruppamento.', { previousAnswer: 'incorrect' })]);
    expect((await client.getProject(id)).coveredTargets).toEqual(['s1']);
    expect(after!.context.domandaAperta).toMatchObject({ domanda: conta });
    expect((await client.getProject(id)).conversation!.entries.at(-1)?.feedbackNodeId).toBe('subquery');
    expect(after!.context).not.toHaveProperty('domandeRisolte');
    // The question solved is one of «basi».
    await choose(id, 'basi');
    expect((await openSection(id, sessionId)).domandeRisolte).toEqual([{ seq: older.seq, domanda: roma }]);
  }, 900_000);

  it('distinguishes an explicit reply from feedback when the Tutor asks a neutral question without judging it', async () => {
    const id = await approvedProject('Risposta senza riscontro');
    const sessionId = await choose(id, 'basi');
    await openSection(id, sessionId);
    const question = 'Come filtri le righe?';
    await say(id, sessionId, 'Partiamo.', [ask('basi', question, { question })]);
    const first = (await client.getProject(id)).conversation!.entries.at(-1)!;
    await choose(id, 'subquery');
    await openSection(id, sessionId);
    const next = 'Che cosa vuoi provare ora?';
    await say(id, sessionId, 'Con WHERE.', [ask('subquery', next, { question: next })], { replyToEntryId: first.entryId });
    const entries = (await client.getProject(id)).conversation!.entries;
    expect(entries.at(-2)?.replyToEntryId).toBe(first.entryId);
    expect(entries.at(-1)).toMatchObject({ action: 'ask', text: next });
    expect(entries.at(-1)).not.toHaveProperty('feedbackNodeId');
  }, 180_000);

  it('does not attribute a verdict to a queued reply to the same question', async () => {
    const id = await approvedProject('Due risposte alla stessa domanda');
    const sessionId = await choose(id, 'basi');
    await openSection(id, sessionId);
    const question = 'Come filtri le righe?';
    await say(id, sessionId, 'Partiamo.', [ask('basi', question, { question })]);
    await say(id, sessionId, 'Puoi precisare?', [explain('basi', 'Scegli solo i clienti di Roma.')]);
    const asked = (await client.getProject(id)).conversation!.entries.find((entry) => entry.text === question)!;
    expect(asked.open).toBe(true);

    const held = Promise.withResolvers<void>();
    const first = "WHERE citta = 'Roma'";
    const next = 'Che cosa vuoi provare ora?';
    const expectedActivationVersion = (await client.getProject(id)).focus.activationVersion;
    const before = tutorCalls.length;
    tutorScript.push({ ...explain('basi', 'Giusto.', { previousAnswer: 'correct' }), when: first, hold: held.promise });
    try {
      await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion, text: first });
      await expect.poll(() => tutorCalls.slice(before).some((call) => call.message === first), { timeout: 120_000 }).toBe(true);
      await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion, text: 'Uso WHERE.', replyToEntryId: asked.entryId });
      expect((await client.getProject(id)).conversation!.entries.at(-1)).toMatchObject({ delivery: 'queued', replyToEntryId: asked.entryId });
      tutorScript.push({ ...ask('basi', next, { question: next }), when: '' });
    } finally {
      held.resolve();
    }
    await tutorTurnDone(client, id);
    const entries = (await client.getProject(id)).conversation!.entries;
    expect(entries.at(-2)?.text).toBe('Giusto.');
    expect(entries.at(-1)).toMatchObject({ action: 'ask', text: next });
    expect(entries.at(-1)).not.toHaveProperty('feedbackNodeId');
  }, 180_000);

  it('lets the learner return to a question left by an explanation after moving to another section', async () => {
    const id = await approvedProject('Domanda nella spiegazione');
    const sessionId = await choose(id, 'basi');
    await openSection(id, sessionId);
    const question = 'Come scegli solo le righe con un prezzo positivo?';
    const text = `WHERE filtra le righe. ${question}`;
    await say(id, sessionId, 'Come si filtra?', [explain('basi', text, { question })]);
    await choose(id, 'subquery');
    await openSection(id, sessionId);
    const earlier = async () => (await client.getProject(id)).conversation!.entries.find((entry) => entry.text === text)!;
    const entry = await earlier();
    expect(entry).toMatchObject({ open: true, hasQuestion: true });
    const [reply] = await say(id, sessionId, 'WHERE prezzo > 0', [explain('subquery', 'Esatto.', { previousAnswer: 'correct' })], { replyToEntryId: entry.entryId });
    expect(reply!.context.domandaAperta).toEqual({ seq: entry.seq, domanda: question, nodeId: 'basi', rispostaOra: true });
    expect(reply!.context.conversation).toMatchObject({ entries: expect.arrayContaining([expect.objectContaining({ seq: entry.seq, text })]) });
    expect(reply!.body).not.toContain('hasQuestion');
    expect((await earlier()).open).toBeFalsy();
  }, 180_000);

  it('records the verdict on the answer in chat of a turn that closes with an exercise', async () => {
    const id = await approvedProject('Verdetto ed esercizio');
    const sessionId = await choose(id, 'basi');
    await openSection(id, sessionId);
    // Already passed at level 1: the exercise is the level-2 item the controlled generator writes.
    await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 'b1', at: now });
    const roma = 'Scrivi una SELECT che restituisca i clienti di Roma.';
    await say(id, sessionId, 'Ciao.', [ask('basi', roma, { targetIds: ['b1'], question: roma })]);
    const exercising = await say(id, sessionId, "SELECT * FROM clienti WHERE citta = 'Roma'. Adesso mettimi alla prova con un esercizio valutato.", [{ name: 'exercise',
      args: { conceptId: 'basi', knowledgeTarget: 'b1', intent: 'Verificare', presentation: { message: 'Giusto. Ecco una prova su questo obiettivo.' }, previousAnswer: 'correct' } }]);
    expect(exercising).toHaveLength(1);
    const administered = async () => (await client.getProject(id)).exercises?.find((exercise) => exercise.targetId === 'b1' && exercise.phase === 'awaiting_answer')?.exerciseId;
    await expect.poll(administered, { timeout: 120_000 }).toBeDefined();
    const exerciseId = (await administered())!;
    const before = tutorCalls.length;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'WHERE' }] } } });
    await expect.poll(async () => (await client.getExercise(id, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    // The return turn of the exercise reads the question as solved.
    await expect.poll(() => tutorCalls.slice(before).some((call) => 'evento' in call.context), { timeout: 120_000 }).toBe(true);
    await tutorTurnDone(client, id);
    const returned = tutorCalls.slice(before).find((call) => 'evento' in call.context)!.context;
    expect(returned.domandeRisolte).toEqual([{ seq: expect.any(Number), domanda: roma }]);
    expect(returned).not.toHaveProperty('domandaAperta');
  }, 900_000);

  it('keeps the original question across history reads, a side question and a choice that sounds like a command', async () => {
    const id = await approvedProject('Una digressione sulle subquery');
    const sessionId = await choose(id, 'basi');
    await openSection(id, sessionId);
    const version = (await client.getProject(id)).focus.activationVersion;
    const question = 'Quale clausola seleziona i clienti di Roma?';
    await say(id, sessionId, 'Proviamo.', [ask('basi', question, { question, targetIds: ['b1'] })]);
    const original = (await client.getProject(id)).conversation!.entries.at(-1)!;
    const aside = 'Quando useresti una subquery?';
    const request = 'Passiamo alle subquery?';
    const attempt = (quote: string) => openNode('subquery', 'Apriamo le subquery.', { learnerRequest: { quote } });
    const choice = 'Quale frase invita a cambiare attività?';
    await say(id, sessionId, aside, [
      { name: 'read_history', args: { sessionId } }, { name: 'read_node', args: { conceptId: 'subquery' } }, attempt(aside),
      ask('basi', choice, { question: choice, response: { kind: 'choice', options: [request, 'Restiamo qui.'] }, targetIds: ['b2'] }),
    ]);
    const log = (await client.getProject(id)).conversation!;
    expect(log.entries.at(-1)?.text).toBe(choice);
    expect(log.entries.find((entry) => entry.entryId === original.entryId)?.open).toBe(true);
    expect(log.reads?.at(-1)?.sources).toEqual([expect.stringMatching(/^storico:/), 'subquery']);
    await say(id, sessionId, request, [attempt(request), explain('basi', 'È un invito. Ora riprendiamo il filtro.')],
      { replyToEntryId: log.entries.at(-1)!.entryId, selectedOption: true });
    const same = await client.getProject(id);
    expect(same.focus.activationVersion).toBe(version);
    expect(same.conversation!.sections).toBeUndefined();
    expect(same.coveredTargets).toEqual(['b2']);
    expect(await tutorTexts(id)).not.toContain('Apriamo le subquery.');
    await say(id, sessionId, "WHERE citta = 'Roma'", [explain('basi', 'Esatto.', { previousAnswer: 'correct' })], { replyToEntryId: original.entryId });
    expect((await client.getProject(id)).coveredTargets).toContain('b1');
    await say(id, sessionId, request, [attempt(request)]);
    expect(await chatNode(id, sessionId)).toBe('subquery');
  }, 900_000);

  it('respects a correction queued after a request, even when both were delivered to the same turn', async () => {
    const id = await approvedProject('Cambio ritirato');
    const sessionId = await choose(id, 'basi');
    await openSection(id, sessionId);
    const version = (await client.getProject(id)).focus.activationVersion;
    const send = (text: string) => client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text });
    const held = Promise.withResolvers<void>();
    const request = 'Apri Subquery';
    tutorScript.push({ ...explain('basi', 'Partiamo dalla SELECT.'), when: 'Riepiloga.', hold: held.promise });
    const before = tutorCalls.length;
    try {
      await send('Riepiloga.');
      await expect.poll(() => tutorCalls[before]?.message, { timeout: 120_000 }).toBe('Riepiloga.');
      await send(request);
      await send('Anzi, restiamo qui.');
      tutorScript.push({ ...openNode('subquery', 'Apro Subquery.', { learnerRequest: { quote: request } }), when: '' },
        { ...explain('basi', 'Restiamo su SELECT.'), when: '' });
    } finally { held.resolve(); }
    await expect.poll(() => tutorCalls.length, { timeout: 120_000 }).toBeGreaterThan(before + 1);
    await tutorTurnDone(client, id);
    const snapshot = await client.getProject(id);
    expect(snapshot.focus.activationVersion).toBe(version);
    expect(snapshot.conversation!.entries.at(-1)?.text).toBe('Restiamo su SELECT.');
    expect(snapshot.conversation!.entries.some((entry) => entry.action === 'open_node')).toBe(false);
  }, 900_000);

  it('lets a newer message cancel a move still in flight without losing that message', async () => {
    const id = await approvedProject('Rettifica in arrivo');
    const sessionId = await choose(id, 'basi');
    await openSection(id, sessionId);
    const version = (await client.getProject(id)).focus.activationVersion;
    const request = 'Passiamo alle subquery?';
    const correction = 'No, restiamo qui.';
    const held = Promise.withResolvers<void>();
    const before = tutorCalls.length;
    tutorScript.push({ ...openNode('subquery', 'Ora le subquery.', { learnerRequest: { quote: request } }), when: request, hold: held.promise },
      { ...explain('basi', 'Va bene, riprendiamo WHERE.'), when: correction });
    try {
      await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text: request });
      await expect.poll(() => tutorCalls[before]?.message, { timeout: 120_000 }).toBe(request);
      await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text: correction });
    } finally { held.resolve(); }
    await tutorTurnDone(client, id);
    const snapshot = await client.getProject(id);
    expect(snapshot.focus.activationVersion).toBe(version);
    expect(snapshot.conversation!.entries.slice(-2)).toMatchObject([
      { author: 'learner', text: correction, delivery: 'delivered' },
      { author: 'tutor', text: 'Va bene, riprendiamo WHERE.' },
    ]);
    expect(await tutorTexts(id)).not.toContain('Ora le subquery.');
  }, 900_000);

  it('takes a request written while the Tutor answered in the next turn, and no request an earlier turn took', async () => {
    const id = await approvedProject('Richiesta presa dal turno');
    const sessionId = await choose(id, 'basi');
    await openSection(id, sessionId);
    // «Cambiamo nodo» is taken by its own turn, which the code closes with the choice of node; the learner stays on «basi».
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: (await client.getProject(id)).focus.activationVersion, text: 'Cambiamo nodo' });
    await tutorTurnDone(client, id);
    const stayed = await say(id, sessionId, 'No, restiamo qui.', [openNode('subquery', 'Passiamo alle subquery.', { learnerRequest: { quote: 'Cambiamo nodo' } }), explain('basi', 'Restiamo sulle basi.')]);
    expect(stayed).toHaveLength(2);
    expect(await chatNode(id, sessionId)).toBe('basi');
    // A request written while a turn runs is queued and taken by the next turn, though the Tutor's reply comes after it in the chat.
    const held = Promise.withResolvers<void>();
    tutorScript.push({ ...explain('basi', 'Risposta lenta.'), when: 'Prima domanda', hold: held.promise });
    const before = tutorCalls.length;
    const version = (await client.getProject(id)).focus.activationVersion;
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text: 'Prima domanda' });
    await expect.poll(() => tutorCalls.slice(before).some((call) => call.message === 'Prima domanda'), { timeout: 120_000 }).toBe(true);
    const original = (await client.getProject(id)).conversation!.entries.findLast((entry) => entry.author === 'tutor')!;
    await client.rephraseTutorEntry(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, entryId: original.entryId, choice: 'example', topic: 'perché passare alle subquery' });
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text: 'Possiamo fare le subquery?' });
    tutorScript.push({ ...openNode('subquery', 'Cambio per la riformulazione.', { learnerRequest: { quote: 'passare alle subquery' } }), when: '' },
      // The chosen form takes a turn of its own: the next message waits for the one after it.
      { ...explain('basi', 'Un esempio sulle basi.'), when: '' });
    tutorScript.push({ ...openNode('subquery', 'Passiamo alle subquery.', { learnerRequest: { quote: 'Possiamo fare le subquery?' } }), when: 'Possiamo fare le subquery?' });
    held.resolve();
    await expect.poll(() => chatNode(id, sessionId), { timeout: 120_000 }).toBe('subquery');
    await tutorTurnDone(client, id);
    expect(await tutorTexts(id)).not.toContain('Cambio per la riformulazione.');
    expect(await tutorTexts(id)).toContain('Passiamo alle subquery.');
  }, 900_000);

  it('takes again, on «Riprova», a queued request whose turn failed, though the turn it waited for completed after it was written', async () => {
    const id = await approvedProject('Richiesta dopo il guasto');
    const sessionId = await choose(id, 'basi');
    await openSection(id, sessionId);
    // Turn A runs while the learner queues the request; then it closes with `next`, writing no entry.
    const held = Promise.withResolvers<void>();
    tutorScript.push({ name: 'next', args: { reason: 'objective_met' }, when: 'Prima domanda', hold: held.promise });
    const before = tutorCalls.length;
    const version = (await client.getProject(id)).focus.activationVersion;
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text: 'Prima domanda' });
    await expect.poll(() => tutorCalls.slice(before).some((call) => call.message === 'Prima domanda'), { timeout: 120_000 }).toBe(true);
    const request = 'Possiamo fare le subquery?';
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text: request });
    // Turn B takes the request and fails: each of its answers declares a target the node does not have.
    tutorScript.push(...[1, 2, 3].map(() => ({ ...explain('basi', 'Ecco le basi.', { targetIds: ['ignoto'] }), when: request })));
    held.resolve();
    await expect.poll(async () => (await client.getProject(id)).conversation?.status, { timeout: 120_000 }).toBe('failed');
    expect(await chatNode(id, sessionId)).toBe('basi');
    // «Riprova»: the retried turn takes the request B took, and the chat moves on it.
    tutorScript.push({ ...openNode('subquery', 'Passiamo alle subquery.', { learnerRequest: { quote: request } }), when: request });
    await client.retryTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: (await client.getProject(id)).focus.activationVersion });
    await expect.poll(() => chatNode(id, sessionId), { timeout: 120_000 }).toBe('subquery');
    await tutorTurnDone(client, id);
  }, 900_000);

  it('takes a plain reply as the answer to the latest question asked, also one an explanation left after an exercise of the panel', async () => {
    const id = await approvedProject('Risposta all’ultima domanda');
    const sessionId = await choose(id, 'basi');
    await openSection(id, sessionId);
    // Already passed at level 1: the panel's exercise is the level-2 item the controlled generator writes.
    await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 'b1', at: now });
    await say(id, sessionId, 'Ciao.', [explain('basi', 'WHERE filtra le righe.', { targetIds: ['b1'] })]);
    const roma = 'Scrivi una SELECT che restituisca i clienti di Roma.';
    await say(id, sessionId, 'Chiaro.', [ask('basi', roma, { targetIds: ['b1'], question: roma })]);
    // Q1 gets no reply: the learner starts an exercise from «Mettiti alla prova»; its return closes with an explanation that leaves Q2.
    const ordina = 'Ordina i clienti per nome.';
    tutorScript.push({ ...explain('basi', `Bene. Adesso: ${ordina}`, { question: ordina }), when: '' });
    await client.administerExercise(id, { commandId: newCommandId(), targetId: 'b1' });
    const administered = async () => (await client.getProject(id)).exercises?.find((exercise) => exercise.targetId === 'b1' && exercise.phase === 'awaiting_answer')?.exerciseId;
    await expect.poll(administered, { timeout: 120_000 }).toBeDefined();
    const exerciseId = (await administered())!;
    const before = tutorCalls.length;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'WHERE' }] } } });
    await expect.poll(async () => (await client.getExercise(id, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(() => tutorCalls.slice(before).some((call) => 'evento' in call.context), { timeout: 120_000 }).toBe(true);
    await tutorTurnDone(client, id);
    // A reply with no «Rispondi» answers Q2, the latest question asked; only Q2 is solved.
    const [reply] = await say(id, sessionId, 'ORDER BY nome', [explain('basi', 'Giusto.', { previousAnswer: 'correct' })]);
    expect(reply!.context.domandaAperta).toEqual({ seq: expect.any(Number), domanda: ordina, rispostaOra: true });
    const [after] = await say(id, sessionId, 'Va bene.');
    expect(after!.context.domandeRisolte).toEqual([{ seq: expect.any(Number), domanda: ordina }]);
  }, 900_000);

  it('takes no command as an answer, and leaves the question to the reply that follows: «Riformula», the exercise button, «Spiegami di nuovo questo», another section', async () => {
    const id = await approvedProject('Comandi senza risposta');
    const sessionId = await choose(id, 'basi');
    await openSection(id, sessionId);
    const roma = 'Scrivi una SELECT che restituisca i clienti di Roma.';
    await say(id, sessionId, 'Ciao.', [ask('basi', roma, { targetIds: ['b1'], question: roma })]);
    const asked = (await client.getProject(id)).conversation!.entries.find((entry) => entry.text === roma)!;
    const open = { seq: asked.seq, domanda: roma };
    // «Riformula» on the question: a learner entry in the words of the button, no answer.
    const before = tutorCalls.length;
    await client.rephraseTutorEntry(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: (await client.getProject(id)).focus.activationVersion, entryId: asked.entryId, choice: 'shorter' });
    await expect.poll(() => tutorCalls.length, { timeout: 120_000 }).toBeGreaterThan(before);
    await tutorTurnDone(client, id);
    expect(tutorCalls[before]!.context.domandaAperta).toEqual(open);
    expect((await client.getProject(id)).coveredTargets).not.toContain('b1');
    // The composer's exercise button.
    const [button] = await say(id, sessionId, EXERCISE_REQUEST_MESSAGE, [explain('basi', 'Prima un esempio.')]);
    expect(button!.context.domandaAperta).toEqual(open);
    // «Spiegami di nuovo questo» on a target of the roadmap: no reply, and no verdict admitted on it.
    const again = 'Spiegami di nuovo questo: Scrivere una SELECT con WHERE';
    tutorScript.push({ ...explain('basi', 'Esatto, risposta giusta.', { previousAnswer: 'correct' }), when: again }, { ...explain('basi', 'Riprendiamo WHERE.'), when: again });
    const beforeAgain = tutorCalls.length;
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: (await client.getProject(id)).focus.activationVersion, text: again,
      explainAgain: { label: 'Spiegami di nuovo questo', targetId: 'b1', targetRevision: '1', level: 2 } });
    await expect.poll(() => tutorCalls.slice(beforeAgain).filter((call) => call.message === again).length, { timeout: 120_000 }).toBe(2);
    await tutorTurnDone(client, id);
    expect(tutorCalls[beforeAgain]!.context.domandaAperta).toEqual(open);
    expect(await tutorTexts(id)).not.toContain('Esatto, risposta giusta.');
    expect((await client.getProject(id)).coveredTargets).not.toContain('b1');
    // No command took the question: it is still open in the chat, and the free reply that follows, judged by the Tutor, answers it and closes it.
    const entries = async () => (await client.getProject(id)).conversation!.entries;
    expect((await entries()).filter((entry) => entry.author === 'learner' && entry.seq > asked.seq).map((entry) => entry.replyToEntryId)).toEqual([undefined, undefined, undefined]);
    expect((await entries()).find((entry) => entry.entryId === asked.entryId)!.open).toBe(true);
    const answer = "SELECT * FROM clienti WHERE citta = 'Roma'";
    const [reply] = await say(id, sessionId, answer, [explain('basi', 'Quasi: manca il filtro giusto.', { previousAnswer: 'incorrect' })]);
    expect(reply!.context.domandaAperta).toEqual({ ...open, rispostaOra: true });
    expect((await entries()).find((entry) => entry.text === answer)!.replyToEntryId).toBe(asked.entryId);
    expect((await client.getProject(id)).coveredTargets).toContain('b1');
    expect((await entries()).find((entry) => entry.entryId === asked.entryId)!.open).toBeFalsy();
    // The first message of another section: the question follows the chat, not solved, and the message does not answer it.
    await choose(id, 'subquery');
    await openSection(id, sessionId);
    const [first] = await say(id, sessionId, 'Iniziamo.');
    expect(first!.context.domandaAperta).toEqual({ ...open, nodeId: 'basi', ultimaRisposta: 'sbagliata' });
    // The closure card lists no question the learner replied to.
    const { activationVersion } = (await client.getProject(id)).focus;
    await client.endSession(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
    const [ended] = (await client.getProjectEventHistory(id, undefined, 20)).events.flatMap((event) => event.type === 'session_ended' ? [event.data] : []);
    expect(ended!.openQuestions.map((question) => question.entryId)).not.toContain(asked.entryId);
  }, 900_000);

  it('LEARNQA: typed help after a question is no answer; the real answer that follows is, and covers the target', async () => {
    const id = await approvedProject('Aiuto prima della risposta');
    const sessionId = await choose(id, 'basi');
    await openSection(id, sessionId);
    const ordina = 'Ordina i clienti per nome.';
    await say(id, sessionId, 'Partiamo.', [ask('basi', `Prova tu. ${ordina}`, { targetIds: ['b2'], question: ordina })]);
    const asked = (await client.getProject(id)).conversation!.entries.find((entry) => entry.text === `Prova tu. ${ordina}`)!;
    // Help typed in the ordinary composer: the Tutor explains and gives no verdict, the question stays in place.
    const [help] = await say(id, sessionId, 'Puoi spiegarmi cosa vuol dire?', [explain('basi', 'ORDER BY mette in ordine le righe secondo una colonna.')]);
    expect(help!.context.domandaAperta).toEqual({ seq: asked.seq, domanda: ordina, rispostaOra: true });
    expect((await client.getProject(id)).coveredTargets ?? []).not.toContain('b2');
    // The real answer replies to the same question, the Tutor judges it, and the target is covered.
    const answer = 'SELECT * FROM clienti ORDER BY nome';
    const [reply] = await say(id, sessionId, answer, [explain('basi', 'Giusto.', { previousAnswer: 'correct' })]);
    expect(reply!.context.domandaAperta).toEqual({ seq: asked.seq, domanda: ordina, rispostaOra: true });
    const entries = (await client.getProject(id)).conversation!.entries;
    expect(entries.find((entry) => entry.text === answer)!.replyToEntryId).toBe(asked.entryId);
    expect((await client.getProject(id)).coveredTargets).toContain('b2');
    const [after] = await say(id, sessionId, 'Va bene.');
    expect(after!.context.domandeRisolte).toEqual([{ seq: asked.seq, domanda: ordina }]);
  }, 900_000);

  it('T02: citing an older question asks for help without closing it or unlocking practice, even without a summary', async () => {
    const id = await approvedProject('Due domande, una richiesta di aiuto');
    const sessionId = await choose(id, 'basi');
    await openSection(id, sessionId);
    const filter = 'Come selezioni i clienti di Roma?';
    const order = 'Come li ordini?';
    await say(id, sessionId, 'Proviamo.', [ask('basi', filter, { targetIds: ['b1'] })]);
    await say(id, sessionId, 'Puoi darmi un indizio?', [ask('basi', order, { question: order, targetIds: ['b2'] })]);
    const entries = async () => (await client.getProject(id)).conversation!.entries;
    const first = (await entries()).find((entry) => entry.text === filter)!;
    const cite = { replyToEntryId: first.entryId };
    const hint = 'Vorrei un esempio, non la soluzione.';
    const [request] = await say(id, sessionId, hint, [explain('basi', 'Prova a individuare la colonna.')], cite);
    expect.soft(request!.context.domandaAperta).toEqual({ seq: first.seq, domanda: filter, rispostaOra: true });
    expect((await entries()).find((entry) => entry.text === hint)).toMatchObject(cite);
    expect.soft((await client.getProject(id)).coveredTargets).toEqual([]);
    expect((await entries()).filter((entry) => entry.open).map((entry) => entry.text)).toEqual([filter, order]);

    const [reply] = await say(id, sessionId, "WHERE citta = 'Roma'", [explain('basi', 'Esatto.', { previousAnswer: 'correct' })], cite);
    expect(reply!.context.domandaAperta).toEqual({ seq: first.seq, domanda: filter, rispostaOra: true });
    expect((await entries()).filter((entry) => entry.open).map((entry) => entry.text)).toEqual([order]);
    expect((await client.getProject(id)).coveredTargets).toEqual(['b1']);
    const [next] = await say(id, sessionId, 'Riprendiamo.');
    expect(next!.context.domandeRisolte).toEqual([{ seq: first.seq, domanda: filter }]);
  }, 900_000);

  it('T02: only an actual choice on this question counts immediately, not the same words typed or a forged option', async () => {
    const id = await approvedProject('Una scelta o una citazione');
    const sessionId = await choose(id, 'basi');
    await openSection(id, sessionId);
    const prompt = 'Con quale clausola ordini i clienti?';
    const options = ['ORDER BY', 'GROUP BY'];
    await say(id, sessionId, 'Una domanda a scelta.', [ask('basi', prompt, { question: prompt, response: { kind: 'choice', options }, targetIds: ['b2'] })]);
    const view = await client.getProject(id);
    const question = view.conversation!.entries.find((entry) => entry.text === prompt)!;
    const base = { sessionId, expectedActivationVersion: view.focus.activationVersion, replyToEntryId: question.entryId };
    const choice = { ...base, selectedOption: true as const, text: 'ORDER BY' };
    await expect(client.sendTutorMessage(id, { ...choice, commandId: newCommandId(), text: 'Aiutami' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(client.sendTutorMessage(id, { ...choice, commandId: newCommandId(), attachments: [{ name: 'file.txt', contentBase64: 'ZGF0aQ==' }] }))
      .rejects.toMatchObject({ status: 400 });
    await say(id, sessionId, 'Che cosa significa la prima opzione?');
    await say(id, sessionId, choice.text, [], { replyToEntryId: question.entryId });
    expect((await client.getProject(id)).coveredTargets).toEqual([]);
    await expect(client.sendTutorMessage(id, { ...choice, commandId: newCommandId(), text: 'HAVING' })).rejects.toMatchObject({ code: 'conflict' });
    const commandId = newCommandId();
    await client.sendTutorMessage(id, { ...choice, commandId });
    await expect(client.sendTutorMessage(id, { ...base, commandId, text: choice.text })).rejects.toMatchObject({ code: 'command_id_reused' });
    expect((await client.getProject(id)).coveredTargets).toEqual(['b2']);
    await tutorTurnDone(client, id);
    const answered = (await client.getProject(id)).conversation!.entries;
    expect(answered.find((entry) => entry.entryId === question.entryId)?.open).toBeFalsy();
    expect(answered.filter((entry) => entry.author === 'learner').map((entry) => entry.text))
      .toEqual(['Una domanda a scelta.', 'Che cosa significa la prima opzione?', choice.text, choice.text]);
    await expect(client.sendTutorMessage(id, { ...choice, commandId: newCommandId() })).rejects.toMatchObject({ code: 'conflict' });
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
