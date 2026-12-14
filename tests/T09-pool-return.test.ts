// T09: the Tutor chooses the target and the code the level (one step above the learner's highest valid pass), the system administers
// a pool item, the Tutor stays silent during the exercise and restarts only from the outcome or the technical failure. Public API, real
// Postgres and worker, controlled HTTP provider.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
let endpointCredentialId = '';
const performanceId = crypto.randomUUID();
const queuedNote = 'arriverà dopo l’esercizio';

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

const tutorScript: { name: string; args: object }[] = [];
const tutorRequests: string[] = [];
const reviewerInputs: string[] = [];
const draftRequests: string[] = [];
let tutorGate: PromiseWithResolvers<void> | undefined;
let generatorGate: PromiseWithResolvers<void> | undefined;
let generatorMode: 'valid' | 'invalid' = 'valid';
/** The background pool fills level 3 with failed preparations: a level-3 exercise is then prepared for the waiting learner. */
let poolWithoutLevel3 = false;
let reviewerFailures = 0;
let verdict: object = partialVerdict;
const exerciseAction = (message: string) => ({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare senza aiuti', presentation: { message } } });
const explainAction = (message: string) => ({ name: 'explain', args: { conceptId: 'joins', intent: 'Commentare', presentation: { message } } });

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

// What the Tutor was told besides its fixed system prompt.
function userPart(body: string): string {
  const { messages } = JSON.parse(body) as { messages: { role: string; content: unknown }[] };
  return messages.filter((message) => message.role !== 'system').map((message) => JSON.stringify(message.content)).join('\n');
}

function userText(input: { messages: { role: string; content: string | { text?: string }[] }[] }): string {
  const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
}

describe('T09: pool exercise chosen by the Tutor, silence during it, return from the outcome or the failure', () => {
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
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 3 }],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        };
        else if (input.model === 'tutor') {
          tutorRequests.push(body);
          const next = tutorScript.shift() ?? explainAction('Commento del Tutor.');
          name = next.name;
          output = next.args;
        } else if (name === 'submit_exercise_draft') {
          draftRequests.push(text);
          const requested = JSON.parse(text) as { itemId: string; level: number };
          if (generatorGate) await generatorGate.promise;
          output = { item: generatorMode === 'invalid' || (poolWithoutLevel3 && requested.level === 3) ? { itemId: requested.itemId } : itemFor(requested.level, requested.itemId) };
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
        if (input.model === 'tutor' && tutorGate) await tutorGate.promise;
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 't09-return@example.test', password: 'a-long-t09-return-password', birthYear: 1990 });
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

  /** A study session on the only concept; `passed`: the levels the learner already passed on t1, so the code asks the next one. */
  async function tutorStudy(topic: string, passed: readonly (1 | 2)[] = []): Promise<{ id: string; sessionId: string; activationVersion: number; seeded: string[] }> {
    generatorMode = 'valid';
    poolWithoutLevel3 = true;
    tutorGate?.resolve();
    generatorGate?.resolve();
    tutorGate = undefined;
    generatorGate = undefined;
    tutorScript.length = 0;
    reviewerFailures = 0;
    const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    const id = project.projectId;
    await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project missing.');
    await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap missing.');
    await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.', 90_000);
    poolWithoutLevel3 = false;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const focus = (await client.getProject(id)).focus;
    const seeded: string[] = [];
    for (const level of passed) seeded.push((await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1', level }))!);
    return { id, sessionId: focus.activeSessionId!, activationVersion: focus.activationVersion, seeded };
  }

  const conversationText = async (id: string) => JSON.stringify((await client.getProject(id)).conversation);

  it('answers a technical evaluation failure with a short message that does not judge, then comments the retried original answer as a fact', async () => {
    // A level-1 pass already recorded: the code asks the Tutor's next exercise at level 2, an open answer the Reviewer evaluates.
    const { id, sessionId, activationVersion, seeded } = await tutorStudy('Guasto di valutazione', [1]);
    const before = tutorRequests.length;
    tutorScript.push(exerciseAction('Proviamo con una domanda aperta.'), explainAction('La valutazione non è riuscita: nessun voto, puoi riprovare.'), explainAction('Hai colto la conservazione delle righe.'));
    tutorGate = Promise.withResolvers<void>();
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
    await expect.poll(() => tutorRequests.length - before, { timeout: 90_000 }).toBe(1);
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: 'Messaggio trattenuto durante la prova' });
    tutorGate.resolve();
    tutorGate = undefined;
    const administered = await eventually(() => client.getProject(id), (view) => (view.exercises ?? []).some(({ exerciseId }) => !seeded.includes(exerciseId)), 'Open exercise missing.');
    const exercise = administered.exercises!.find(({ exerciseId }) => !seeded.includes(exerciseId))!;
    expect(exercise.item?.type).toBe('open_short');
    // The learner sees the pool item, not a question the Tutor wrote in its own message.
    expect(exercise.item?.prompt).toContain('(livello 2)');
    expect(JSON.stringify(exercise)).not.toContain('Proviamo con una domanda aperta.');
    expect(JSON.stringify(exercise)).not.toContain('Perché conserva le righe di sinistra anche senza');

    reviewerFailures = 2;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: openAnswer } } });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'easy' });
    const failed = await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.phase === 'error', 'Technical failure missing.');
    expect(failed).not.toHaveProperty('evidence');
    // Exactly one Tutor turn for the failure, taking the held message: it knows «non valutato» and never the answer.
    await expect.poll(() => tutorRequests.length - before, { timeout: 90_000 }).toBe(2);
    const failureTurn = userPart(tutorRequests.at(-1)!);
    expect(failureTurn).toMatch(/tipo\W+valutazione_non_riuscita/);
    expect(failureTurn).toContain('Messaggio trattenuto durante la prova');
    expect(failureTurn).not.toContain(openAnswer);
    expect(failureTurn).not.toMatch(/tipo\W+esito_esercizio|rispostaDelLearner|rispostaDiRiferimento/);
    await eventually(() => conversationText(id), (text) => text.includes('nessun voto, puoi riprovare'), 'Failure message missing.');
    // Absence check: no further Tutor turn follows the failure message.
    await delay(1_000);
    expect(tutorRequests.length - before).toBe(2);

    // The retry judges the original answer, once, and the outcome is then given to the Tutor as a fact.
    verdict = partialVerdict;
    const reviewerBefore = reviewerInputs.length;
    await client.retryExerciseEvaluation(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId });
    const evaluated = await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.phase === 'evaluated', 'Retry did not complete.');
    expect(evaluated).toMatchObject({ answer: { response: { text: openAnswer } }, evidence: { outcome: 'partial' } });
    expect(reviewerInputs.slice(reviewerBefore)).toHaveLength(1);
    expect(reviewerInputs.at(-1)).toContain(openAnswer);
    await expect.poll(() => tutorRequests.length - before, { timeout: 90_000 }).toBe(3);
    const comment = userPart(tutorRequests.at(-1)!);
    expect(comment).toMatch(/tipo\W+esito_esercizio/);
    expect(comment).toContain('partial');
    expect(comment).toContain('Le righe di sinistra restano');
    expect(comment).toContain('Perché conserva le righe di sinistra anche senza');
    await delay(1_000);
    expect(tutorRequests.length - before).toBe(3);
    expect((await client.getProject(id)).exercises?.filter(({ exerciseId }) => !seeded.includes(exerciseId))).toHaveLength(1);
  }, 240_000);

  it('refuses targets on the message that answers a failed evaluation: it covers nothing (TUTOR12)', async () => {
    const { id, sessionId, activationVersion, seeded } = await tutorStudy('Guasto senza copertura', [1]);
    const before = tutorRequests.length;
    tutorScript.push(exerciseAction('Proviamo con una domanda aperta.'),
      { name: 'explain', args: { conceptId: 'joins', intent: 'Commentare', presentation: { message: 'Valutazione non riuscita, ma intanto hai capito la LEFT JOIN.' }, targetIds: ['t1'] } },
      explainAction('La valutazione non è riuscita: puoi riprovare.'));
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
    const administered = await eventually(() => client.getProject(id), (view) => (view.exercises ?? []).some(({ exerciseId }) => !seeded.includes(exerciseId)), 'Open exercise missing.');
    const exercise = administered.exercises!.find(({ exerciseId }) => !seeded.includes(exerciseId))!;
    reviewerFailures = 2;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: openAnswer } } });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.phase === 'error', 'Technical failure missing.');
    // The failure turn's first message declares t1: refused, the Tutor rewrites it without targets, and only that one reaches the chat.
    await eventually(() => conversationText(id), (text) => text.includes('puoi riprovare.'), 'Failure message missing.');
    expect(tutorRequests.length - before).toBe(3);
    expect(userPart(tutorRequests.at(-1)!)).toContain('targetIds vuoto');
    expect(await conversationText(id)).not.toContain('intanto hai capito la LEFT JOIN');
  }, 240_000);

  it('redelivers a crashed evaluation and a restarted web without a second comment or a second administration', async () => {
    const { id, sessionId, activationVersion } = await tutorStudy('Riconsegna degli eventi');
    tutorScript.push(exerciseAction('Una prova a risposta chiusa.'));
    const before = tutorRequests.length;
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
    const administered = await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'Closed exercise missing.');
    const exercise = administered.exercises![0]!;
    await expect.poll(() => tutorRequests.length - before).toBe(1);

    // The worker dies with the evaluation accepted but not yet run; the whole system then restarts.
    await environment.killWorkers();
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o2'] } } });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'easy' });
    expect((await client.getExercise(id, exercise.exerciseId)).phase).toBe('evaluating');
    expect(tutorRequests.length - before).toBe(1);
    await environment.killWeb();
    await environment.restart();
    connect();
    await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.phase === 'evaluated', 'Redelivered evaluation missing.', 60_000);
    await expect.poll(() => tutorRequests.length - before, { timeout: 90_000 }).toBe(2);
    expect(userPart(tutorRequests.at(-1)!)).toMatch(/tipo\W+esito_esercizio/);

    const database = createDatabase(environment.databaseUrl);
    try {
      // Redelivery of every kind: restart again and announce the finished turn a second time.
      await environment.restart();
      connect();
      await database.pool.query("SELECT pg_notify('mentat_tutor_turns', id::text) FROM tutor_turns WHERE exercise_id IS NOT NULL");
      await delay(2_000);
      expect(tutorRequests.length - before).toBe(2);
      const turns = await database.pool.query<{ status: string; trigger_key: string }>('SELECT status, trigger_key FROM tutor_turns WHERE exercise_id=$1', [exercise.exerciseId]);
      expect(turns.rows).toEqual([{ status: 'completed', trigger_key: `outcome:${exercise.exerciseId}` }]);
    } finally { await database.pool.end(); }
    const final = await client.getProject(id);
    expect(final.exercises).toHaveLength(1);
    expect(final.conversation?.entries.filter((entry) => entry.author === 'tutor' && entry.text === 'Commento del Tutor.')).toHaveLength(1);
    const history = await client.getProjectEventHistory(id, undefined, 100);
    expect(history.events.filter((event) => event.type === 'exercise_administered')).toHaveLength(1);
    expect(history.events.filter((event) => event.type === 'exercise_evaluation_completed')).toHaveLength(1);

    // Erasing the session removes the exercise, its return turn and the comment, and starts no further turn.
    expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session erased.');
    const erasureDatabase = createDatabase(environment.databaseUrl);
    try {
      const left = await erasureDatabase.pool.query('SELECT (SELECT count(*) FROM tutor_turns WHERE exercise_id=$1) AS turns, (SELECT count(*) FROM exercise_administrations WHERE id=$1) AS exercises', [exercise.exerciseId]);
      expect(left.rows[0]).toMatchObject({ turns: '0', exercises: '0' });
    } finally { await erasureDatabase.pool.end(); }
    await delay(1_000);
    expect(tutorRequests.length - before).toBe(2);
  }, 240_000);

  it('keeps a message behind a prepared exercise until the outcome, then delivers it with the comment', async () => {
    // Levels 1 and 2 already passed: the code asks level 3, which the pool does not hold, so the item is prepared for the learner.
    const { id, sessionId, activationVersion, seeded } = await tutorStudy('Preparazione interattiva', [1, 2]);
    const before = tutorRequests.length;
    generatorGate = Promise.withResolvers<void>();
    const draftsBefore = draftRequests.length;
    tutorScript.push(exerciseAction('Una prova più impegnativa.'));
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
    await expect.poll(() => draftRequests.length - draftsBefore, { timeout: 90_000 }).toBe(1);
    await eventually(() => client.getProject(id), (view) => JSON.stringify(view.conversation).includes('Una prova più impegnativa.') && view.conversation?.status === 'idle', 'Tutor turn did not close.');
    expect((await client.getProject(id)).exercises?.filter(({ exerciseId }) => !seeded.includes(exerciseId))).toHaveLength(0);

    // The exercise is still being prepared: a message waits, it does not start an ordinary Tutor turn.
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: 'Scrivo mentre prepari' });
    const waiting = await client.getProject(id);
    expect(waiting.conversation?.entries.find((entry) => entry.text === 'Scrivo mentre prepari')).toMatchObject({ delivery: 'queued', deliveryNote: queuedNote });
    await delay(1_000);
    expect(tutorRequests.length - before).toBe(1);

    generatorGate.resolve();
    generatorGate = undefined;
    const administered = await eventually(() => client.getProject(id), (view) => (view.exercises ?? []).some(({ exerciseId }) => !seeded.includes(exerciseId)), 'Prepared exercise missing.', 60_000);
    const exercise = administered.exercises!.find(({ exerciseId }) => !seeded.includes(exerciseId))!;
    expect(exercise.item?.prompt).toContain('livello 3');
    expect(administered.conversation?.entries.find((entry) => entry.text === 'Scrivo mentre prepari')).toMatchObject({ delivery: 'queued', deliveryNote: queuedNote });
    await delay(1_000);
    expect(tutorRequests.length - before).toBe(1);

    verdict = { criteria: [{ id: 'c1', met: true, quote: 'Le righe di sinistra restano' }, { id: 'c2', met: true, quote: 'i NULL riempiono la destra' }], misconceptions: [], flags: [] };
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: openAnswer } } });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'effortful' });
    await expect.poll(() => tutorRequests.length - before, { timeout: 90_000 }).toBe(2);
    expect(tutorRequests.at(-1)).toContain('Scrivo mentre prepari');
    expect(userPart(tutorRequests.at(-1)!)).toMatch(/tipo\W+esito_esercizio/);
    expect((await client.getProject(id)).conversation?.entries.find((entry) => entry.text === 'Scrivo mentre prepari')).toMatchObject({ delivery: 'delivered' });
  }, 240_000);

  it('shows the verification as unavailable when no item exists and generation fails, keeps chat open and invents no evidence', async () => {
    const { id, sessionId, activationVersion, seeded } = await tutorStudy('Verifica non disponibile', [1, 2]);
    const failedPool = new Set((await client.getProject(id)).exercisePreparations?.filter((entry) => entry.status === 'failed').map(({ workId }) => workId));
    generatorMode = 'invalid';
    const before = tutorRequests.length;
    tutorScript.push(exerciseAction('Una prova impegnativa.'), exerciseAction('Ancora una prova impegnativa.'), explainAction('Allora continuiamo a parlare di join.'));
    tutorGate = Promise.withResolvers<void>();
    // The learner asks: the exercise of that turn is a learner's request (FLAKY: the opening turn, which answers no message, would ask
    // for it as automatic work, and its failure would not stop the next learner's request).
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: 'Mettimi alla prova' });
    await expect.poll(() => tutorRequests.length - before, { timeout: 90_000 }).toBe(1);
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: 'Una domanda che aspetta' });
    tutorGate.resolve();
    tutorGate = undefined;
    // The preparation fails: the held message is delivered to a normal turn; the second exercise attempt is sent back to the Tutor.
    const settled = await eventually(() => client.getProject(id), (view) => JSON.stringify(view.conversation).includes('Allora continuiamo a parlare di join.'), 'Tutor did not continue after the unavailability.', 90_000);
    expect(tutorRequests.length - before).toBe(3);
    expect(tutorRequests[before + 1]).toContain('Una domanda che aspetta');
    const own = (exercises: readonly { exerciseId: string }[] | undefined) => (exercises ?? []).filter(({ exerciseId }) => !seeded.includes(exerciseId));
    expect(own(settled.exercises)).toHaveLength(0);
    const failed = settled.exercisePreparations?.filter((entry) => entry.level === 3 && entry.status === 'failed' && !failedPool.has(entry.workId));
    expect(failed).toHaveLength(1);
    // The verification shows as unavailable: the failed learner's request stops the next one on the panel too.
    expect(settled.preparationStops).toContainEqual(expect.objectContaining({ targetId: 't1', level: 3, workId: failed![0]!.workId }));
    expect(JSON.stringify(settled.conversation)).not.toContain('Ancora una prova impegnativa.');
    expect(((settled.learning?.evidence ?? []) as { administrationId: string }[]).filter(({ administrationId }) => !seeded.includes(administrationId))).toHaveLength(0);
    // Chat keeps working.
    const receipt = await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: 'Possiamo andare avanti?' });
    expect(receipt.status).toBe('completed');
    await expect.poll(() => tutorRequests.length - before, { timeout: 90_000 }).toBe(4);
    expect(own((await client.getProject(id)).exercises)).toHaveLength(0);
  }, 240_000);

  it('sends an exercise on an unknown target or with a level chosen by the Tutor back to the Tutor without administering anything', async () => {
    const { id, sessionId, activationVersion } = await tutorStudy('Prova non valida');
    const before = tutorRequests.length;
    tutorScript.push(
      { name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't-unknown', intent: 'Verificare', presentation: { message: 'Prova inventata.' } } },
      { name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 2, intent: 'Verificare', presentation: { message: 'Livello inventato.' } } },
      explainAction('Allora spieghiamo le join.'),
    );
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
    const settled = await eventually(() => client.getProject(id), (view) => JSON.stringify(view.conversation).includes('Allora spieghiamo le join.') || view.conversation?.status === 'failed', 'Tutor did not settle.');
    expect(tutorRequests.length - before).toBe(3);
    expect(settled.exercises ?? []).toHaveLength(0);
    expect(JSON.stringify(settled.conversation)).not.toMatch(/Prova inventata|Livello inventato/);
  }, 240_000);
});
