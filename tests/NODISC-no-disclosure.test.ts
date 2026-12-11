// NODISC: no surface shows an exercise's solution before its evaluation is committed (MVP:1137), tested on the two surfaces the
// final review found without a test: the learner's event streams before the commit, and the data export of exercises still pending.
// Real web server, worker and Postgres; the only stand-in is the HTTP model provider. Every hidden part of the stored item carries a
// marker string that cannot occur by chance (reference answer, each criterion, hints, the rationale of a wrong option); the correct
// option is a boolean, so its marker is the serialized key `"correct":`, which no learner view has. The assertions search whole
// serialized payloads and whole archive files for the markers, never a list of fields.
// The Tutor echoes back every marker it finds in its own request: if the product handed it the solution before the evaluation, the
// echo would reach the conversation events of the stream.
import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { inflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const REFERENCE = 'NODISC-RIFERIMENTO-q7v3k9';
const CRITERION_ONE = 'NODISC-CRITERIO-UNO-m2x8';
const CRITERION_TWO = 'NODISC-CRITERIO-DUE-r5t1';
const OPEN_HINT = 'NODISC-SUGGERIMENTO-APERTO-w4j6';
const CHOICE_HINT = 'NODISC-SUGGERIMENTO-CHIUSO-h9c2';
const RATIONALE = 'NODISC-MOTIVO-DISTRATTORE-p3z7';
const CORRECT_OPTION = '"correct":';
const OPEN_MARKERS = [REFERENCE, CRITERION_ONE, CRITERION_TWO, OPEN_HINT];
const CHOICE_MARKERS = [CHOICE_HINT, RATIONALE, CORRECT_OPTION];
const MARKERS = [...OPEN_MARKERS, ...CHOICE_MARKERS];

const PASSWORD = 'a-long-nodisc-password';
const performanceId = crypto.randomUUID();
const base = { knowledgeTarget: 't1', targetRevision: '1', difficultyBand: 'intermediate', estimatedDurationSeconds: 60, version: 1, status: 'draft' } as const;
function itemFor(level: number, itemId: string): object {
  if (level === 1) return { ...base, itemId, memoryMeasurement: 'none', level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
    hints: [CHOICE_HINT],
    options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false, distractorRationale: RATIONALE }, { id: 'o3', text: 'CROSS JOIN', correct: false }] };
  // Not a recall item: a recall item may not carry hints, and the hints are one more hidden part to search for.
  return { ...base, itemId, memoryMeasurement: 'none', level, type: 'open_short',
    prompt: `Perché una LEFT JOIN può restituire valori NULL nelle colonne di destra? (livello ${level})`,
    hints: [OPEN_HINT],
    referenceAnswer: `${REFERENCE}: conserva le righe di sinistra e riempie con NULL le colonne di destra.`,
    evaluation: { criteria: [{ id: 'c1', text: `${CRITERION_ONE}: righe di sinistra conservate` }, { id: 'c2', text: `${CRITERION_TWO}: NULL per mancata corrispondenza` }] } };
}
const openAnswer = { kind: 'answer', response: { type: 'open_short', text: 'Le righe di sinistra restano e i NULL riempiono la destra.' } } as const;
const closedAnswer = { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } as const;
const verdict = { criteria: [{ id: 'c1', met: true, quote: 'Le righe di sinistra restano' }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] };

type TutorAction = { name: string; args: { presentation: { message: string } } & Record<string, unknown> };
const exerciseAction = (message: string): TutorAction => ({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare senza aiuti', presentation: { message } } });
const explainAction = (message: string): TutorAction => ({ name: 'explain', args: { conceptId: 'joins', intent: 'Commentare', presentation: { message } } });
const tutorScript: TutorAction[] = [];
/** One entry per Reviewer call, consumed in order; an empty script answers with `verdict`. */
type ReviewerStep = 'busy' | 'server_error' | 'hold';
const reviewerSteps: ReviewerStep[] = [];
let reviewerHeld: PromiseWithResolvers<void> | undefined;
let reviewerCalls = 0;

let environment: TestEnvironment;
let server: Server;

type Jar = { cookie: string };
function fetchWith(jar: Jar): typeof fetch {
  return async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (jar.cookie) headers.set('cookie', jar.cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) jar.cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  };
}

function streamCall(response: ServerResponse, model: string, name: string, args: unknown): void {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(`data: ${JSON.stringify({ id: 'nodisc', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ id: 'nodisc', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
  response.end('data: [DONE]\n\n');
}

function userText(input: { messages: { role: string; content: string | { text?: string }[] }[] }): string {
  const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
}

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(100);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

/** The markers a serialized payload or file contains. */
const markersIn = (text: string, markers: readonly string[] = MARKERS) => markers.filter((marker) => text.includes(marker));

type Frame = { event: string; data: string };
/**
 * Reads a learner event stream (the routes the SDK's `subscribeProject` and `subscribeProjects` open) and keeps every frame with its
 * whole serialized payload, facts, provisional events and controls alike, in arrival order.
 */
function record(jar: Jar, path: string): { frames: Frame[]; stop: () => Promise<void> } {
  const frames: Frame[] = [];
  const controller = new AbortController();
  const reading = (async () => {
    const response = await fetchWith(jar)(`${environment.baseUrl}${path}`, { signal: controller.signal });
    expect(response.status).toBe(200);
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let end = buffer.indexOf('\n\n');
      while (end >= 0) {
        const lines = buffer.slice(0, end).split('\n');
        buffer = buffer.slice(end + 2);
        const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
        if (data) frames.push({ event: lines.find((line) => line.startsWith('event:'))?.slice(6).trim() ?? 'message', data });
        end = buffer.indexOf('\n\n');
      }
    }
  })().catch((error: unknown) => { if (!controller.signal.aborted) throw error; });
  return { frames, stop: async () => { controller.abort(); await reading; } };
}

const factOf = (frame: Frame) => JSON.parse(frame.data) as { type?: string; kind?: string; projectId?: string; refs?: { exerciseId?: string }; data?: unknown };
/** The frames delivered before the committed evaluation of the exercise: the commit's own event and everything after it are left out. */
function beforeCommit(frames: readonly Frame[], exerciseId: string): Frame[] {
  const commit = frames.findIndex((frame) => frame.event === 'exercise_evaluation_completed' && factOf(frame).refs?.exerciseId === exerciseId);
  expect(commit, `the stream must deliver the committed evaluation of ${exerciseId}`).toBeGreaterThan(0);
  return frames.slice(0, commit);
}
const leaks = (frames: readonly Frame[], markers: readonly string[]) =>
  frames.flatMap((frame) => markersIn(frame.data, markers).length ? [`${frame.event}: ${markersIn(frame.data, markers).join(', ')}`] : []);
const exerciseEvents = (frames: readonly Frame[], exerciseId: string) =>
  frames.filter((frame) => factOf(frame).refs?.exerciseId === exerciseId).map((frame) => frame.event);

/** A ZIP read with nothing but the format (F22). */
function zipEntries(archive: Buffer): Map<string, string> {
  let end = archive.length - 22;
  while (end >= 0 && archive.readUInt32LE(end) !== 0x06054b50) end -= 1;
  const entries = new Map<string, string>();
  let offset = archive.readUInt32LE(end + 16);
  for (let index = 0; index < archive.readUInt16LE(end + 10); index += 1) {
    const method = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const local = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = archive.subarray(start, start + compressedSize);
    entries.set(name, (method === 8 ? inflateRawSync(data) : data).toString('utf8'));
    offset += 46 + nameLength + archive.readUInt16LE(offset + 30) + archive.readUInt16LE(offset + 32);
  }
  return entries;
}

/** Requests the export through the public command, waits for that export, downloads it through its route and returns every file. */
async function exported(client: MentatClient, jar: Jar): Promise<Map<string, string>> {
  const { exportId } = await client.requestDataExport({ commandId: newCommandId() });
  const ready = await eventually(() => client.getDataExport(), (view) => view?.exportId === exportId && view.status === 'completed', 'The export did not complete.', 120_000);
  const response = await fetchWith(jar)(`${environment.baseUrl}${ready!.downloadUrl!}`);
  expect(response.status).toBe(200);
  return zipEntries(Buffer.from(await response.arrayBuffer()));
}

async function learner(email: string, admin: MentatClient): Promise<{ client: MentatClient; jar: Jar }> {
  await admin.createAccount({ email, password: PASSWORD, birthYear: 1994 });
  const jar: Jar = { cookie: '' };
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: fetchWith(jar) });
  await client.login({ identifier: email, password: PASSWORD });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  return { client, jar };
}

/** A project with an approved roadmap, its background pool settled and a session active on the only concept. */
async function study(client: MentatClient, topic: string): Promise<{ id: string; sessionId: string; activationVersion: number }> {
  const { projectId: id } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project not ready.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap not proposed.');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
  await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  const { focus } = await client.getProject(id);
  return { id, sessionId: focus.activeSessionId!, activationVersion: focus.activationVersion };
}

describe('NODISC: nessuna soluzione prima della valutazione, negli eventi e nell’export', () => {
  let admin: MentatClient;
  const adminJar: Jar = { cookie: '' };

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', async () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        const tool = input.tools[0]!.function.name;
        if (input.model === 'tutor') {
          const action = tutorScript.shift() ?? explainAction('Commento del Tutor.');
          const echoed = markersIn(body);
          const message = echoed.length ? `${action.args.presentation.message} ${echoed.join(' ')}` : action.args.presentation.message;
          streamCall(response, input.model, action.name, { ...action.args, presentation: { ...action.args.presentation, message } });
        } else if (tool === 'propose_roadmap') {
          streamCall(response, input.model, tool, {
            version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
            targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
            performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
          });
        } else if (tool === 'submit_exercise_draft') {
          const requested = JSON.parse(userText(input)) as { itemId: string; level: number };
          streamCall(response, input.model, tool, { item: itemFor(requested.level, requested.itemId) });
        } else if (tool === 'submit_solver_feedback') {
          streamCall(response, input.model, tool, { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
        } else if (tool === 'submit_exercise_decision') {
          streamCall(response, input.model, tool, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(userText(input)) as { draft: object }).draft });
        } else if (tool === 'submit_verdict') {
          reviewerCalls += 1;
          const step = reviewerSteps.shift();
          if (step === 'busy') {
            response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '2' });
            response.end(JSON.stringify({ error: { message: 'Rate limit reached' } }));
            return;
          }
          if (step === 'server_error') {
            response.writeHead(500, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ error: { message: 'provider failed' } }));
            return;
          }
          if (step === 'hold') await reviewerHeld!.promise;
          streamCall(response, input.model, tool, verdict);
        } else {
          response.writeHead(500).end();
        }
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Provider not listening');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    admin = new MentatClient({ baseUrl: environment.baseUrl!, fetch: fetchWith(adminJar) });
    await admin.bootstrap({ code: await createBootstrapCode(environment), email: 'nodisc-admin@example.test', password: PASSWORD, birthYear: 1980 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
      await admin.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
  }, 180_000);

  afterAll(async () => {
    reviewerHeld?.resolve();
    await environment?.close();
    if (server) { server.closeAllConnections(); const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('SSE: dalla somministrazione al commit, guasto e valutazione in corso compresi, nessun evento porta soluzione, riferimento, criteri o opzione corretta', async () => {
    const { client, jar } = await learner('nodisc-stream@example.test', admin);
    const { id, sessionId, activationVersion } = await study(client, 'Eventi prima del commit');
    const after = (await client.getProject(id)).asOfSeq;
    const streams = [record(jar, `/api/projects/${id}/events?after=${after}&protocol=1`), record(jar, `/api/events?protocol=1&project=${id}:${after}`)];
    let open = '';
    let closed = '';
    try {
      // The first study exercise of the target is closed (level 1) and scored by the code; once it is passed the Tutor's next exercise
      // is open (level 2): the Reviewer is first busy, then fails twice: «Valutazione non disponibile».
      tutorScript.push(exerciseAction('Una prova a risposta chiusa.'), exerciseAction('Proviamo con una domanda aperta.'), explainAction('La valutazione non è riuscita: nessun voto.'), explainAction('Fine della prova.'));
      reviewerSteps.push('busy', 'server_error', 'server_error');
      await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
      closed = (await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'Closed exercise not administered.')).exercises![0]!.exerciseId;
      await eventually(() => client.getExercise(id, closed), (view) => view.phase === 'awaiting_answer', 'Closed exercise not shown.');
      await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: closed, answer: closedAnswer });
      await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: closed, choice: 'easy' });
      await eventually(() => client.getExercise(id, closed), (view) => view.phase === 'evaluated', 'The closed answer was not evaluated.');
      for (const { frames } of streams) {
        await eventually(async () => exerciseEvents(frames, closed), (events) => events.includes('exercise_evaluation_completed'), 'The closed outcome was not streamed.', 30_000);
      }

      // After the commit the Tutor administers the open exercise; its first evaluation fails.
      open = (await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 1, 'Open exercise not administered.')).exercises!.find(({ exerciseId }) => exerciseId !== closed)!.exerciseId;
      await eventually(() => client.getExercise(id, open), (view) => view.phase === 'awaiting_answer', 'Open exercise not shown.');
      await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: open, answer: openAnswer });
      await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: open, choice: 'easy' });
      await eventually(() => client.getExercise(id, open), (view) => view.phase === 'error', 'The failed attempt did not end in error.');
      await eventually(async () => (await client.getProject(id)).conversation?.status, (status) => status === 'idle', 'The Tutor did not comment the failure.');

      // The retry reaches the Reviewer, which holds its verdict: the evaluation is in progress and not committed.
      reviewerHeld = Promise.withResolvers<void>();
      reviewerSteps.push('hold');
      const calls = reviewerCalls;
      await client.retryExerciseEvaluation(id, { commandId: newCommandId(), exerciseId: open });
      await eventually(async () => reviewerCalls, (count) => count > calls, 'The retry did not reach the Reviewer.');
      expect((await client.getExercise(id, open)).phase).toBe('evaluating');
      for (const { frames } of streams) await eventually(async () => exerciseEvents(frames, open), (events) => events.includes('exercise_evaluation_retried'), 'The retry was not streamed.', 30_000);
      await delay(2_000);
      reviewerHeld.resolve();
      await eventually(() => client.getExercise(id, open), (view) => view.phase === 'evaluated', 'The retried evaluation was not committed.');
      for (const { frames } of streams) {
        await eventually(async () => exerciseEvents(frames, open), (events) => events.includes('exercise_evaluation_completed'), 'The open outcome was not streamed.', 30_000);
      }
    } finally {
      for (const stream of streams) await stream.stop();
    }

    for (const { frames } of streams) {
      const openWindow = beforeCommit(frames, open);
      const closedWindow = beforeCommit(frames, closed);
      // The windows hold every phase before the commit: administration, answer, difficulty, failure, the busy wait, the retry.
      expect(exerciseEvents(openWindow, open)).toEqual(expect.arrayContaining(['exercise_administered', 'exercise_answer_submitted', 'exercise_difficulty_closed', 'exercise_evaluation_failed', 'exercise_evaluation_retried']));
      expect(openWindow.some((frame) => frame.event === 'provisional' && factOf(frame).kind === 'provider_busy')).toBe(true);
      expect(openWindow.some((frame) => frame.data.includes('La valutazione non è riuscita: nessun voto.'))).toBe(true);
      expect(exerciseEvents(closedWindow, closed)).toEqual(expect.arrayContaining(['exercise_administered', 'exercise_answer_submitted', 'exercise_difficulty_closed']));
      // No payload before its commit carries a hidden part of the item. The closed exercise's solution is legitimately shown once it is
      // committed, before the open exercise exists: the open window is searched for the open item's markers.
      expect(leaks(closedWindow, MARKERS)).toEqual([]);
      expect(leaks(openWindow, OPEN_MARKERS)).toEqual([]);
      // The same stream does carry the markers once each evaluation is committed: the search can find them.
      expect(markersIn(frames[openWindow.length]!.data)).toEqual(OPEN_MARKERS);
      expect(markersIn(frames[closedWindow.length]!.data)).toEqual(CHOICE_MARKERS);
    }
  }, 480_000);

  it('export: un esercizio somministrato senza risposta e uno con risposta non valutata non portano la soluzione in nessun file; dopo la valutazione la soluzione è nel record dell’esercizio', async () => {
    const { client, jar } = await learner('nodisc-export@example.test', admin);
    // Two projects, so the pending exercise of one does not block the other.
    const answered = await study(client, 'Export con risposta');
    // The open item is the target's required level: a test-out reaches it without a level-1 pass (a study exercise would be closed).
    const openId = await administeredExerciseId(client, answered.id, { commandId: newCommandId(), targetId: 't1', testOut: true });
    await eventually(() => client.getExercise(answered.id, openId), (view) => view.phase === 'awaiting_answer', 'Open exercise not shown.');
    await client.submitExerciseAnswer(answered.id, { commandId: newCommandId(), exerciseId: openId, answer: openAnswer });
    // Answered and accepted, not evaluated: the evaluation waits for the perceived difficulty.
    await eventually(() => client.getExercise(answered.id, openId), (view) => view.phase === 'difficulty_pending', 'The answer was not accepted.');
    const pending = await study(client, 'Export in attesa');
    const closedId = await administeredExerciseId(client, pending.id, { commandId: newCommandId(), targetId: 't1' });
    await eventually(() => client.getExercise(pending.id, closedId), (view) => view.phase === 'awaiting_answer', 'Closed exercise not shown.');

    const before = await exported(client, jar);
    const exercisesBefore = JSON.parse(before.get('data/evidences.json')!) as { records: { exerciseId: string; phase: string }[] };
    expect(exercisesBefore.records.map(({ exerciseId, phase }) => ({ exerciseId, phase }))).toEqual(expect.arrayContaining([
      { exerciseId: openId, phase: 'difficulty_pending' }, { exerciseId: closedId, phase: 'awaiting_answer' },
    ]));
    expect([...before].flatMap(([name, content]) => markersIn(content).map((marker) => `${name}: ${marker}`))).toEqual([]);

    await client.closeExerciseDifficulty(answered.id, { commandId: newCommandId(), exerciseId: openId, choice: 'easy' });
    await client.submitExerciseAnswer(pending.id, { commandId: newCommandId(), exerciseId: closedId, answer: closedAnswer });
    await client.closeExerciseDifficulty(pending.id, { commandId: newCommandId(), exerciseId: closedId, choice: 'easy' });
    await eventually(() => client.getExercise(answered.id, openId), (view) => view.phase === 'evaluated', 'Open answer not evaluated.');
    await eventually(() => client.getExercise(pending.id, closedId), (view) => view.phase === 'evaluated', 'Closed answer not evaluated.');

    // The export contract: «dopo la valutazione, la soluzione», in the exercise's own record of `evidences`.
    const after = await exported(client, jar);
    const exercisesAfter = JSON.parse(after.get('data/evidences.json')!) as { records: { exerciseId: string; phase: string; solution?: unknown }[] };
    const solutionOf = (exerciseId: string) => JSON.stringify(exercisesAfter.records.find((entry) => entry.exerciseId === exerciseId)?.solution ?? null);
    expect(markersIn(solutionOf(openId))).toEqual(OPEN_MARKERS);
    expect(markersIn(solutionOf(closedId))).toEqual(CHOICE_MARKERS);
  }, 480_000);
});
