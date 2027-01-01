// FIXTB: regression tests for the T09 review (return from the exercise outcome or failure): attachments taken over by the
// return turn, a return that finds the Tutor still answering, the causation of the work started by a return turn, and the
// explicit retry of a failed return turn. Public API, real Postgres and worker, controlled HTTP provider.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXERCISE_REQUEST_MESSAGE } from '../packages/contract/src/index';
import { contestEvaluation, createDatabase } from '../packages/db/src/index';
import { readGenerationHistory } from '../apps/worker/src/generation-context';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
let endpointCredentialId = '';
const performanceId = crypto.randomUUID();

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};
function connect() { client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch }); }

const base = { knowledgeTarget: 't1', targetRevision: '1', difficultyBand: 'intermediate', estimatedDurationSeconds: 60, version: 1, status: 'draft' } as const;
function itemFor(level: number, itemId: string): object {
  if (level === 1) return { ...base, itemId, memoryMeasurement: 'none', level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
    options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }, { id: 'o3', text: 'CROSS JOIN', correct: false }] };
  const recall = level === 2;
  return { ...base, itemId, memoryMeasurement: recall ? 'recall' : 'none', level, type: 'open_short',
    prompt: `Perché una LEFT JOIN può restituire valori NULL nelle colonne di destra? (livello ${level})`,
    artifacts: [{ type: 'text', goal: 'Materiale testuale: clienti {id: 1}; tabella ordini vuota.' }],
    referenceAnswer: 'Perché conserva le righe di sinistra anche senza corrispondenza e riempie con NULL le colonne di destra.',
    evaluation: { criteria: [{ id: 'c1', text: 'Dice che le righe di sinistra sono conservate', ...(recall ? { measurement: 'recall' } : {}) }, { id: 'c2', text: 'Collega i NULL alla mancata corrispondenza', ...(recall ? { measurement: 'recall' } : {}) }] } };
}
const openAnswer = 'Le righe di sinistra restano e i NULL riempiono la destra.';
const partialVerdict = { criteria: [{ id: 'c1', met: true, quote: 'Le righe di sinistra restano' }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] };

type TutorAction = { name: string; args: object };
/**
 * Each test's project carries a tag in its goal, which every Tutor request repeats in its context: scripted answers, provider faults,
 * the gate and the counted requests belong to the project of the request, so a late turn of another test's project consumes nothing.
 */
const tutorScripts = new Map<string, TutorAction[]>();
/** One entry per Tutor invocation of the tagged project, consumed in order: an HTTP status the provider fails with. */
const tutorFaults = new Map<string, number[]>();
const tutorRequests: string[] = [];
const requestsOf = (tag: string) => tutorRequests.filter((body) => body.includes(tag));
const tagOf = (body: string) => [...tutorScripts.keys()].find((tag) => body.includes(tag));
const reviewerInputs: string[] = [];
const draftRequests: string[] = [];
let tutorGate: PromiseWithResolvers<void> | undefined;
/** The project whose Tutor requests the gate holds. */
let gatedTag = '';
let generatorGate: PromiseWithResolvers<void> | undefined;
let generatorMode: 'valid' | 'invalid' = 'valid';
let reviewerFailures = 0;
let verdict: object = partialVerdict;
const exerciseAction = (message: string) => ({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare senza aiuti', presentation: { message } } });
const explainAction = (message: string) => ({ name: 'explain', args: { conceptId: 'joins', intent: 'Commentare', presentation: { message } } });

const file = (name: string, content: string) => ({ name, contentBase64: Buffer.from(content).toString('base64') });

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

// What the Tutor was told besides its fixed system prompt.
function userPart(body: string): string {
  const { messages } = JSON.parse(body) as { messages: { role: string; content: unknown }[] };
  return messages.filter((message) => message.role !== 'system').map((message) => JSON.stringify(message.content)).join('\n');
}

function userText(input: { messages: { role: string; content: string | { text?: string }[] }[] }): string {
  const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
}

describe('FIXTB: the return of an exercise to the Tutor', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', async () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        let name = input.tools[0]!.function.name;
        const text = userText(input);
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        };
        else if (input.model === 'tutor') {
          tutorRequests.push(body);
          const tag = tagOf(body);
          const fault = tag === undefined ? undefined : tutorFaults.get(tag)?.shift();
          if (fault) {
            response.writeHead(fault, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ error: { message: 'controlled failure' } }));
            return;
          }
          const next = (tag === undefined ? undefined : tutorScripts.get(tag)?.shift()) ?? explainAction('Commento del Tutor.');
          name = next.name;
          output = next.args;
        } else if (name === 'submit_exercise_draft') {
          draftRequests.push(text);
          const requested = JSON.parse(text) as { itemId: string; level: number };
          if (generatorGate) await generatorGate.promise;
          output = { item: generatorMode === 'invalid' ? { itemId: requested.itemId } : itemFor(requested.level, requested.itemId) };
        } else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else if (name === 'submit_verdict') {
          reviewerInputs.push(text);
          if (reviewerFailures > 0) {
            reviewerFailures--;
            response.writeHead(500, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ error: { message: 'server_error' } }));
            return;
          }
          output = verdict;
        } else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(text) as { draft: object }).draft };
        if (input.model === 'tutor' && tutorGate && body.includes(gatedTag)) await tutorGate.promise;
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
    connect();
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixtb-return@example.test', password: 'a-long-fixtb-return-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    tutorGate?.resolve();
    generatorGate?.resolve();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  let studies = 0;
  /** A project studied with the Tutor; `level` 2 seeds a valid level 1 pass first, so that the Tutor's exercise is an open one of level 2. */
  async function tutorStudy(topic: string, level: 1 | 2 = 1): Promise<{ id: string; sessionId: string; activationVersion: number; tag: string; script: TutorAction[]; faults: number[]; seeded: string | null }> {
    generatorMode = 'valid';
    tutorGate?.resolve();
    generatorGate?.resolve();
    tutorGate = undefined;
    generatorGate = undefined;
    reviewerFailures = 0;
    const tag = `[fixtb-return-project-${++studies}]`;
    const script: TutorAction[] = [];
    const faults: number[] = [];
    tutorScripts.set(tag, script);
    tutorFaults.set(tag, faults);
    const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: `Join ${tag}`, expectedCapabilities: 'Query' } });
    const id = project.projectId;
    await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project missing.');
    await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap missing.');
    await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.', 90_000);
    const seeded = level === 2 ? await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1' }) : null;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const focus = (await client.getProject(id)).focus;
    return { id, sessionId: focus.activeSessionId!, activationVersion: focus.activationVersion, tag, script, faults, seeded };
  }
  /** The exercise the Tutor administered (not the seeded pass). */
  const tutorExercise = async (id: string, seeded: string | null) => (await eventually(() => client.getProject(id),
    (view) => (view.exercises ?? []).some(({ exerciseId }) => exerciseId !== seeded), 'Exercise missing.')).exercises!.find(({ exerciseId }) => exerciseId !== seeded)!;

  const conversationText = async (id: string) => JSON.stringify((await client.getProject(id)).conversation);

  const closedAnswer = { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } as const;
  const openAnswerFor = { kind: 'answer', response: { type: 'open_short', text: openAnswer } } as const;

  it('erases with the session the attachment of a message that the return turn took over', async () => {
    const { id, sessionId, activationVersion, tag, script } = await tutorStudy('Allegati al ritorno');
    const marker = 'allegato_di_ritorno_9c41';
    script.push(exerciseAction('Una prova a risposta chiusa.'));
    tutorGate = Promise.withResolvers<void>();
    gatedTag = tag;
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
    await expect.poll(() => requestsOf(tag).length, { timeout: 60_000 }).toBe(1);
    // Written while the exercise is being introduced: held until the outcome, then owned by the return turn.
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: 'Appunti durante la prova', attachments: [file('ritorno.txt', marker)] });
    tutorGate.resolve();
    tutorGate = undefined;
    const administered = await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'Closed exercise missing.');
    const exercise = administered.exercises![0]!;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: closedAnswer });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'easy' });
    await expect.poll(() => requestsOf(tag).length, { timeout: 60_000 }).toBe(2);
    expect(requestsOf(tag).at(-1)).toContain('Appunti durante la prova');
    await expect.poll(async () => (await client.getProject(id)).conversation?.status, { timeout: 60_000 }).toBe('idle');
    const attachment = (await client.getProject(id)).attachments?.find((entry) => entry.name === 'ritorno.txt');
    expect(attachment).toBeDefined();

    expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session erased.');
    const database = createDatabase(environment.databaseUrl);
    try {
      const left = await database.pool.query("SELECT 1 FROM project_attachments WHERE id=$1 UNION ALL SELECT 1 FROM repository_contents WHERE search_text LIKE '%' || $2 || '%'", [attachment!.attachmentId, marker]);
      expect(left.rowCount).toBe(0);
    } finally { await database.pool.end(); }
    expect((await client.getProject(id)).attachments ?? []).toHaveLength(0);
  }, 240_000);

  it('commits a retried evaluation while the Tutor still answers the failure, then comments the outcome once that turn is over', async () => {
    const { id, sessionId, activationVersion, tag, script, seeded } = await tutorStudy('Ritorno con turno attivo', 2);
    const check = { errorCheck: { kind: 'unknown' } };
    const failure = explainAction('La valutazione non è riuscita: nessun voto.');
    const outcome = explainAction('Hai colto la conservazione delle righe.');
    script.push(exerciseAction('Proviamo con una domanda aperta.'), { ...failure, args: { ...failure.args, ...check } }, { ...outcome, args: { ...outcome.args, ...check } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
    const exercise = await tutorExercise(id, seeded);
    await expect.poll(() => requestsOf(tag).length, { timeout: 60_000 }).toBe(1);

    reviewerFailures = 2;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: openAnswerFor });
    // The Tutor is held while it writes the message about the failure.
    tutorGate = Promise.withResolvers<void>();
    gatedTag = tag;
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.phase === 'error', 'Technical failure missing.', 60_000);
    await expect.poll(() => requestsOf(tag).length, { timeout: 60_000 }).toBe(2);

    // The learner retries at once and the evaluation ends before the Tutor has finished: it must still be committed.
    verdict = partialVerdict;
    await client.retryExerciseEvaluation(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId });
    const evaluated = await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.phase === 'evaluated', 'The retried evaluation was not committed.', 60_000);
    expect(evaluated).toMatchObject({ evidence: { outcome: 'partial' } });
    tutorGate.resolve();
    tutorGate = undefined;
    // The outcome is commented by one Tutor turn that starts after the one that was answering.
    await expect.poll(() => requestsOf(tag).length, { timeout: 60_000 }).toBe(3);
    expect(userPart(requestsOf(tag).at(-1)!)).toMatch(/tipo\W+esito_esercizio/);
    await eventually(() => conversationText(id), (text) => text.includes('Hai colto la conservazione delle righe.'), 'Outcome comment missing.', 60_000);
    await expect.poll(async () => (await client.getProject(id)).conversation?.status, { timeout: 60_000 }).toBe('idle');
    const comments = (await client.getProject(id)).conversation!.entries.filter((entry) => entry.author === 'tutor');
    expect(comments.map((entry) => entry.text)).toContain('La valutazione non è riuscita: nessun voto.');
    expect(comments.at(-1)?.text).toContain('completa solo il punto');
    // A return turn is stored with the end of the turn it waited for: once the conversation is idle, no further turn is pending.
    expect(requestsOf(tag)).toHaveLength(3);
  }, 240_000);

  it.each(['ordinary', 'comparison', 'pending ask', 'new question', 'late challenge', 'comparison challenge', 'gap', 'gap challenge', 'outside', 'outside challenge', 'outside pending ask'] as const)('D01/D02/D04/D05: recovers a comment without regrading or taking a pending reply (%s)', async (scenario) => {
    const { id, sessionId, activationVersion, tag, script, seeded } = await tutorStudy('Verifica dopo il riavvio', 2);
    const ask = scenario.endsWith('pending ask');
    const question = 'Quale tabella conserva tutte le sue righe?';
    const comparing = scenario === 'comparison' || scenario === 'comparison challenge';
    const challenged = scenario.endsWith('challenge');
    const failed = comparing || scenario === 'new question';
    const outside = scenario.startsWith('outside');
    const quote = 'In SQL un NULL equivale a zero';
    const correction = 'NULL indica un valore mancante. Lo zero invece è un numero.';
    const message = scenario === 'new question' ? question : comparing ? 'Il numero di righe cambia nella conclusione.' : 'Riparti dalla condizione che produce i NULL.';
    const first = comparing ? '12 righe' : 'Le righe di sinistra restano';
    const second = comparing ? 'quindi 21 righe' : 'la destra viene eliminata';
    const errorCheck = { kind: comparing ? 'comparison' : 'principle', criterionId: 'c2', basis: first, step: second };
    if (ask) script.push({ name: 'ask', args: { ...explainAction(question).args, response: { kind: 'free_text' } } });
    script.push(exerciseAction('Prova una join.'), { name: 'explain', args: {
      ...explainAction(message).args, ...(scenario === 'gap challenge' ? { targetIds: ['t1'] } : {}),
      ...(outside ? { outsideCorrections: [correction] } : scenario.startsWith('gap') ? {} : { errorCheck }),
      ...(scenario === 'new question' ? { question } : {}),
    } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
    if (ask) {
      await eventually(() => client.getProject(id), (project) => project.conversation?.status === 'idle' && project.conversation.entries.some((e) => e.text === question), 'Question missing.');
      await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: EXERCISE_REQUEST_MESSAGE });
    }
    const { exerciseId } = await tutorExercise(id, seeded);
    verdict = outside ? { ...partialVerdict, misconceptions: [{ text: 'equates null with zero', quote, criterionId: null }] }
      : failed ? { ...partialVerdict, criteria: partialVerdict.criteria.map(({ id }) => ({ id, met: false, quote: null })) } : partialVerdict;
    const before = reviewerInputs.length;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId,
      answer: { kind: 'answer', response: { type: 'open_short', text: outside ? `${first}. ${quote}.` : `${first}${comparing ? ';' : ','} ${second}.` } } });
    const hold = Promise.withResolvers<void>();
    tutorGate = hold;
    gatedTag = tag;
    const db = createDatabase(environment.databaseUrl);
    const lock = await db.pool.connect();
    try {
      await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await expect.poll(() => requestsOf(tag).length, { timeout: 60_000 }).toBe(ask ? 3 : 2);
      const graded = await client.getExercise(id, exerciseId);
      if (graded.phase !== 'evaluated') throw new Error('Missing evaluation.');
      expect(graded.evidence.outcome).toBe(failed ? 'fail' : 'partial');
      await lock.query('BEGIN');
      const owner = await lock.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id=$1 FOR UPDATE', [id]);
      hold.resolve();
      const saved = await eventually(async () => (await db.pool.query<{ raw_output: unknown; trace: unknown; partial_text: string | null }>(
        `SELECT a.raw_output, a.trace, a.partial_text FROM provider_attempts a JOIN tutor_turns t ON t.id=a.tutor_turn_id
         WHERE t.exercise_id=$1 AND a.validation='accepted' AND a.raw_output IS NOT NULL`, [exerciseId])).rows[0],
      (attempt) => !!attempt, 'No durable Tutor action.');
      expect(JSON.stringify(saved)).not.toContain(first);
      expect(JSON.stringify(saved)).not.toContain(second);
      if (!failed) expect(saved).toMatchObject({ partial_text: null });
      if (outside) {
        expect(JSON.stringify(saved?.trace)).not.toContain(correction);
        expect(JSON.stringify(saved?.raw_output)).not.toContain(quote);
      }
      await environment.killWeb();
      await lock.query('COMMIT');
      try {
        if (challenged) {
          const result = await contestEvaluation(db.pool, {
            accountId: owner.rows[0]!.account_id, projectId: id, commandId: newCommandId(), exerciseId, now: new Date(),
          });
          expect(result.kind).toBe('completed');
        }
      } finally {
        await environment.restart();
        connect();
      }
      const recovered = await eventually(() => client.getProject(id), (project) => project.conversation?.status === 'idle', 'Comment not recovered.');
      const expected = challenged ? 'Hai contestato la valutazione. Lascio da parte questo risultato.' : message;
      const entries = recovered.conversation!.entries.filter((entry) => entry.text?.includes(expected) || entry.text?.includes(message));
      expect(entries).toHaveLength(1);
      if (outside) {
        const comments = recovered.conversation!.entries.filter((entry) => entry.text?.includes(correction));
        expect(comments).toHaveLength(challenged ? 0 : 1);
        if (!challenged) {
          expect(entries[0]!.text).toContain(`${message}\n\n**A parte, senza effetto sul voto.** ${correction}`);
        }
      }
      if (challenged) {
        expect(entries[0]!.text).toBe(expected);
        const coverage = await db.pool.query(`SELECT covered_target_ids FROM tutor_entries WHERE id=$1`, [entries[0]?.entryId]);
        expect(coverage.rows).toEqual([{ covered_target_ids: [] }]);
      } else if (scenario === 'ordinary') expect(entries[0]!.text).toContain('cerca un controesempio');
      else if (scenario === 'gap' || scenario === 'outside') expect(entries[0]!.text).toContain('completa solo il punto');
      else if (scenario === 'outside pending ask') expect(entries[0]!.text).not.toContain('Se vuoi,');
      else if (comparing && !challenged) expect(entries[0]!.text).toContain('confronta le cifre');
      else expect(entries[0]!.text).toBe(expected);
      if (ask) expect(recovered.conversation?.pausedQuestion).toMatchObject({ exerciseId, text: question });
      expect(requestsOf(tag)).toHaveLength(ask ? 3 : 2);
      expect(reviewerInputs).toHaveLength(before + 1);
      const history = await client.getProjectEventHistory(id, undefined, 100);
      expect(history.events.filter((event) => event.type === 'exercise_evaluation_completed' && event.data.exerciseId === exerciseId)).toHaveLength(1);
      const view = await client.getExercise(id, exerciseId);
      expect(view).toMatchObject({ evidence: graded.evidence });
      if (challenged) expect(view).toMatchObject({ contestation: { eventId: expect.any(String) } });
      if (outside) {
        const history = await readGenerationHistory(db.pool, { accountId: owner.rows[0]!.account_id, projectId: id, targetId: 't1', roadmap: null });
        const seen = history.seenExercises.find((item) => item.itemId === graded.item?.itemId);
        expect(seen?.outcome).toBe(challenged ? 'not_evaluated' : 'partial');
        expect(seen?.errors?.misconceptions).toBeUndefined();
        if (challenged) expect(history.evidenceIds).not.toContain(graded.evidence.evidenceId);
        else expect(seen?.errors?.unmetCriteria).toEqual(['Collega i NULL alla mancata corrispondenza']);
      }
      if (scenario === 'new question') {
        const text = 'Quella di sinistra.';
        await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text });
        const answered = await eventually(() => client.getProject(id), (project) => project.conversation?.status === 'idle'
          && project.conversation.entries.some((entry) => entry.text === text), 'Reply not delivered.');
        expect(answered.conversation!.entries.find((entry) => entry.text === text)?.replyToEntryId).toBe(entries[0]!.entryId);
      }
    } finally {
      hold.resolve();
      tutorGate = undefined;
      await lock.query('ROLLBACK');
      lock.release();
      await db.pool.end();
    }
  }, 180_000);
  it.each(['valid', 'invalid'] as const)('keeps no learner command as the cause of a preparation started by a return turn (generation %s)', async (mode) => {
    const { id, sessionId, activationVersion, script } = await tutorStudy(`Causazione ${mode}`);
    script.push(exerciseAction('Una prova a risposta chiusa.'), exerciseAction('Ora una prova più impegnativa.'), explainAction('Proseguiamo.'), explainAction('Ancora un passo.'));
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
    const administered = await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'Closed exercise missing.');
    const exercise = administered.exercises![0]!;
    const known = new Set(administered.exercisePreparations!.map(({ workId }) => workId));
    // The level 1 pass moves the ladder to level 2, whose pool items are taken out (a retirement is a fact the selection honours):
    // the Tutor's next exercise, requested after the outcome, needs a new preparation.
    const database = createDatabase(environment.databaseUrl);
    try {
      await database.pool.query(
        `INSERT INTO exercise_item_retirements (project_id, item_id, work_id, reason, note, target_id, target_revision, level, retired_at)
         SELECT project_id, item_id, work_id, 'manual', 'test', target_id, target_revision, level, now() FROM exercise_preparations
         WHERE project_id=$1 AND status='admitted' AND target_id='t1' AND level=2 AND item_id IS NOT NULL`, [id]);
    } finally { await database.pool.end(); }
    generatorMode = mode;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: closedAnswer });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'easy' });
    const asked = (view: { exercisePreparations?: { workId: string; level: number; status: string }[] }) => (view.exercisePreparations ?? []).filter((entry) => !known.has(entry.workId) && entry.level === 2);
    const settled = await eventually(() => client.getProject(id),
      (view) => asked(view).some((entry) => entry.status !== 'pending') && (mode === 'invalid' || (view.exercises?.length ?? 0) > 1),
      'The level-2 preparation did not settle.', 90_000);
    expect(asked(settled).filter((entry) => entry.status === 'failed')).toHaveLength(mode === 'invalid' ? 1 : 0);
    // Every event stored by the system is in the public history, and none names a learner command as its cause.
    const history = await client.getProjectEventHistory(id, undefined, 100);
    const preparation = history.events.filter((event) => event.type === 'exercise_preparation_completed' || event.type === 'exercise_preparation_failed');
    expect(preparation.some((event) => event.type === (mode === 'invalid' ? 'exercise_preparation_failed' : 'exercise_preparation_completed'))).toBe(true);
    for (const event of preparation) expect(event.causedBy).toBeUndefined();
  }, 240_000);

  it.each(['rephrase', 'rephrase then text', 'challenge'] as const)('D05: retries an interrupted read with the current evidence and preserves queued requests (%s)', async (mode) => {
    const { id, sessionId, activationVersion, tag, script, faults, seeded } = await tutorStudy('Riprova dopo la lettura del nodo', 2);
    const quote = 'Un NULL vale zero';
    const correction = 'NULL indica un dato assente, non il numero zero.';
    const message = 'Hai indicato le righe conservate.';
    const reworded = 'Prova a spiegare una join.';
    const later = 'Sì, le righe di sinistra restano tutte.';
    const session = { sessionId, expectedActivationVersion: activationVersion };
    script.push(exerciseAction('Prova una join.'), { name: 'read_node', args: { conceptId: 'joins' } });
    await client.startTutor(id, { ...session, commandId: newCommandId() });
    const { exerciseId } = await tutorExercise(id, seeded);
    const original = (await client.getProject(id)).conversation!.entries.find((entry) => entry.action === 'exercise')!;
    verdict = { ...partialVerdict, misconceptions: [{ text: 'equates null with zero', quote, criterionId: null }] };
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId,
      answer: { kind: 'answer', response: { type: 'open_short', text: `Le righe di sinistra restano. ${quote}.` } } });
    const hold = Promise.withResolvers<void>();
    tutorGate = hold;
    gatedTag = tag;
    try {
      await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await expect.poll(() => requestsOf(tag).length, { timeout: 60_000 }).toBe(2);
      faults.push(401);
      if (mode !== 'challenge') await client.rephraseTutorEntry(id, { ...session, commandId: newCommandId(), entryId: original.entryId, choice: 'shorter' });
      if (mode === 'rephrase then text') await client.sendTutorMessage(id, { ...session, commandId: newCommandId(), text: 'Ricorda anche le righe di sinistra.' });
    } finally { hold.resolve(); }
    await eventually(() => client.getProject(id), (project) => project.conversation?.status === 'failed', 'Did not fail after reading the grade.');
    if (mode === 'challenge') {
      await client.contestEvaluation(id, { commandId: newCommandId(), exerciseId });
      script.push(explainAction('Lascio da parte questo risultato.'));
    } else script.push({ name: 'explain', args: { ...explainAction(message).args, outsideCorrections: [correction] } }, explainAction(reworded), ...(mode === 'rephrase then text' ? [explainAction(later)] : []));
    await client.retryTutor(id, { ...session, commandId: newCommandId() });
    const result = await eventually(() => client.getProject(id), (project) => project.conversation?.status === 'idle', 'The retry did not finish.');
    const entries = result.conversation!.entries.filter((entry) => entry.author === 'tutor' && !entry.interrupted);
    const retried = userPart(requestsOf(tag)[3]!);
    expect(retried).toContain('confirmedReads');
    if (mode === 'challenge') {
      expect(retried).toContain('esito_contestato');
      expect(retried).not.toContain(quote);
      expect(entries.some((entry) => entry.text.includes(correction))).toBe(false);
    } else {
      expect(retried).toContain(quote);
      // The text was sent after the choice, so it waits for its own turn: the comment, the variant, then the answer to the text.
      if (mode === 'rephrase then text') {
        expect(retried).not.toContain('Ricorda anche le righe di sinistra.');
        expect(entries.pop()).toMatchObject({ text: later });
      }
      expect(entries.at(-2)?.text).toContain(correction);
      expect(entries.at(-2)?.rephraseOf).toBeUndefined();
      expect(entries.at(-1)).toMatchObject({ text: reworded, rephraseOf: original.entryId });
    }
  }, 120_000);

  it('D05: a plain resume answers the queued rephrase without an extra opening turn', async () => {
    const { id, sessionId, activationVersion, tag, script } = await tutorStudy('Riapertura senza alcun esercizio');
    const session = { sessionId, expectedActivationVersion: activationVersion };
    const message = 'Una LEFT JOIN mantiene tutte le righe della tabella di sinistra.';
    const short = 'Conserva tutte le righe a sinistra.';
    script.push(explainAction(message), explainAction('Seconda spiegazione.'), explainAction(short));
    await client.startTutor(id, { ...session, commandId: newCommandId() });
    const first = await eventually(() => client.getProject(id), (project) => project.conversation?.status === 'idle', 'The first message did not arrive.');
    const original = first.conversation!.entries.find((entry) => entry.text === message)!;
    const hold = Promise.withResolvers<void>();
    tutorGate = hold;
    gatedTag = tag;
    try {
      await client.sendTutorMessage(id, { ...session, commandId: newCommandId(), text: 'E poi?' });
      await expect.poll(() => requestsOf(tag).length, { timeout: 60_000 }).toBe(2);
      await client.rephraseTutorEntry(id, { ...session, commandId: newCommandId(), entryId: original.entryId, choice: 'shorter' });
      await client.endSession(id, { ...session, commandId: newCommandId() });
    } finally { hold.resolve(); }
    const ended = await client.getProject(id);
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: ended.focus.activationVersion, nodeId: 'joins', sessionId });
    const resumed = await eventually(() => client.getProject(id), (project) => project.conversation?.status === 'idle', 'Resume did not finish.');
    const messages = resumed.conversation!.entries.filter((entry) => entry.author === 'tutor' && !entry.interrupted);
    expect(messages.map((entry) => entry.text)).toEqual([message, short]);
    expect(messages.at(-1)?.rephraseOf).toBe(original.entryId);
  }, 120_000);

  it.each(['failure', 'outcome'] as const)('keeps the %s fact when the failed return turn is retried explicitly', async (kind) => {
    const { id, sessionId, activationVersion, tag, script, faults, seeded } = await tutorStudy(`Riprova del ritorno ${kind}`, kind === 'failure' ? 2 : 1);
    script.push(exerciseAction('Ecco la prova.'), explainAction('Eccomi, dopo il guasto.'));
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
    const exercise = await tutorExercise(id, seeded);
    await expect.poll(() => requestsOf(tag).length, { timeout: 60_000 }).toBe(1);

    // The Tutor's comment on the return fails (credential rejected): the learner presses «Riprova».
    faults.push(401);
    if (kind === 'failure') reviewerFailures = 2;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: kind === 'failure' ? openAnswerFor : closedAnswer });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getProject(id)).conversation?.status, { timeout: 60_000 }).toBe('failed');
    expect(requestsOf(tag)).toHaveLength(2);

    await client.retryTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
    await expect.poll(() => requestsOf(tag).length, { timeout: 60_000 }).toBe(3);
    const retried = userPart(requestsOf(tag).at(-1)!);
    expect(retried).toMatch(kind === 'failure' ? /tipo\W+valutazione_non_riuscita/ : /tipo\W+esito_esercizio/);
    if (kind === 'failure') expect(retried).not.toContain(openAnswer);
    await eventually(() => conversationText(id), (text) => text.includes('Eccomi, dopo il guasto.'), 'Retried comment missing.', 60_000);
  }, 240_000);
});
