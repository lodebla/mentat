import { expect, it } from 'vitest';
import type { TeachBackStrategy } from '../packages/contract/src/index';
import { createDatabase, listSessions, readHistory, readSummarySources, searchHistory } from '../packages/db/src/index';
import { readLimits } from '../packages/instance/src/limits';
import { tutorRequestContext } from '../packages/testing/src/tutor-requests';
import { newCommandId } from '../packages/sdk/src/index';
import { admit, teach } from './fixtures/adaptive';
import { studyEnvironment } from './fixtures/study';

const answer = (intent: TeachBackStrategy, message: string) => ({ name: 'explain', args: { conceptId: 'a', intent, presentation: { message } } });
const explain = (presentation: object) => ({ name: 'explain', args: { conceptId: 'a', intent: 'spiega', presentation } });
const missingRule = { name: 'explain', args: { conceptId: 'a', intent: 'allievo', presentation: { kind: 'regola' } } };
const question = 'Quanto vale il braccio della leva?';
const ask = { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, question, response: { kind: 'free_text' } } };
const exercise = { name: 'exercise', args: { conceptId: 'a', knowledgeTarget: 'a1', intent: 'Verificare', presentation: { message: 'Una prova.' } } };

it('fa scegliere il ruolo sul solo testo inviato, senza voto, risposta implicita, cambio di nodo o secondo invio', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  const gate = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, send } = await project('Le leve');
    const first = await send('Storia da non copiare nel confronto', ask);
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const before = await chat();
    const preferences = await client.getStudyCoach(projectId);
    const base = { sessionId, expectedActivationVersion: 1 };
    const teachBack = { afterTurnId: before.turnId!, conceptId: 'a', topic: 'Quando conviene allungare la leva?' };
    const command = { ...base, commandId: newCommandId(), text: 'Allungo il braccio per fare meno fatica.', teachBack };
    const start = () => client.sendTutorMessage(projectId, command);
    const count = requests.length;
    await expect(client.sendTutorMessage(projectId, { ...command, replyToEntryId: first.entryId, commandId: newCommandId() })).rejects.toMatchObject({ status: 400 });
    await expect(client.sendTutorMessage(projectId, { ...command, teachBack: { ...teachBack, conceptId: 'b' }, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    const message = 'Vuoi confrontarti con il Critico? Indica solo la scelta. Il Critico non leggerà questa spiegazione.';
    const verdict = { ...answer('critico', 'La risposta è corretta.').args, previousAnswer: 'correct' };
    enqueue({ name: 'explain', args: verdict, hold: gate.promise }, exercise,
      { name: 'explain', args: { conceptId: 'a', intent: 'critico', presentation: { kind: 'invito' } } });
    const [receipt, duplicate] = await Promise.all([start(), start()]);
    expect(duplicate).toEqual(receipt);
    await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(count + 1);
    const request = JSON.parse(requests[count]!) as { tools: { function: { name: string } }[]; messages: { role: string; content: unknown }[] };
    expect(request.tools.map((tool) => tool.function.name)).toEqual(['explain']);
    expect(tutorRequestContext(requests[count]!)).toEqual({ title: 'Alfa', conceptId: 'a', topic: teachBack.topic, text: command.text });
    expect(requests[count]).not.toContain('Storia da non copiare');
    expect(requests[count]).not.toContain(question);
    expect(JSON.stringify(request.messages.filter((item) => item.role === 'system'))).not.toContain(teachBack.topic);
    await expect(client.sendTutorMessage(projectId, { ...command, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    await expect(client.sendTutorMessage(projectId, { ...command, teachBack: { ...teachBack, strategy: 'spiega' } })).rejects.toMatchObject({ code: 'command_id_reused' });
    gate.resolve();
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('idle');
    const after = await chat();
    expect(after.entries.slice(before.entries.length).map(({ author, text, teachBack, replyToEntryId }) => [author, text, teachBack, replyToEntryId])).toEqual([
      ['learner', command.text, { topic: teachBack.topic }, undefined], ['tutor', message, { entryId: receipt.refs.entryId, role: 'critico', move: 'invito', turnId: receipt.refs.turnId }, undefined],
    ]);
    expect(after.entries.find((entry) => entry.entryId === first.entryId)?.open).toBe(true);
    expect(after.exerciseInFlight).toBeFalsy();
    expect((await db.query('SELECT question_outcome FROM tutor_entries WHERE id=$1', [first.entryId])).rows).toEqual([{ question_outcome: null }]);
    expect((await db.query('SELECT 1 FROM study_guidance WHERE entry_id=$1', [after.entries.at(-1)!.entryId])).rowCount).toBe(0);
    expect(await client.getStudyCoach(projectId)).toMatchObject({ version: preferences.version, preferences: preferences.preferences, active: { guidance: preferences.active!.guidance } });
    const accountId = (await db.query('SELECT account_id FROM projects WHERE id=$1', [projectId])).rows[0].account_id;
    const caller = { projectId, accountId, limits: readLimits().history };
    const ordinary = before.entries.map((entry) => entry.entryId);
    for (const scope of [sessionId, null]) {
      const sources = await readSummarySources(db, { projectId, sessionId: scope, afterSeq: 0 });
      expect(sources.map((source) => source.entryId)).toEqual(ordinary);
    }
    const history = await readHistory(db, caller, { sessionId });
    if ('error' in history) throw new Error(history.error);
    expect(history.items.map((item) => item.entryId)).toEqual(ordinary);
    expect(await listSessions(db, caller, {})).toMatchObject({ sessions: [{ sessionId, messages: ordinary.length }] });
    expect(await searchHistory(db, caller, { query: 'fatica' })).toEqual({ results: [] });
    expect(await searchHistory(db, caller, { query: 'leva' })).toMatchObject({ results: [{ entryId: first.entryId }] });
    expect(await start()).toEqual(receipt);
    await expect(client.sendTutorMessage(projectId, { ...command, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    enqueue(explain({ kind: 'mancante', message: 'Quale regola manca?' }), { name: 'explain', args: { ...missingRule.args, conceptId: 'b' } }, missingRule);
    const revision = await client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), text: 'Cambiamo nodo',
      teachBack: { afterTurnId: after.turnId!, conceptId: 'a', strategy: 'allievo' } });
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('idle');
    const revised = await chat();
    expect(revised.nextStep).toBeUndefined();
    expect(revised.entries.slice(-2)).toMatchObject([
      { text: 'Cambiamo nodo', teachBack: { strategy: 'allievo' } },
      { text: expect.stringMatching(/regola[^?]*\?$/i), teachBack: { entryId: revision.refs.entryId, role: 'allievo' } },
    ]);
    expect(requests[count + 3]).not.toContain(command.text);
    expect((await client.getStudyCoach(projectId)).active?.guidance).toEqual(preferences.active!.guidance);
    expect((await db.query('SELECT 1 FROM exercise_evidences WHERE project_id=$1', [projectId])).rowCount).toBe(0);
    const normal = await send('Credo sia un metro.', teach('Riprendiamo dalla misura.'));
    expect(normal.teachBack).toBeUndefined();
    const resumed = JSON.stringify(tutorRequestContext(requests.at(-1)!));
    expect(resumed).toContain('Cambiamo nodo');
    expect(resumed).not.toContain(command.text);
    expect((await chat()).entries.at(-2)?.replyToEntryId).toBe(first.entryId);
    await client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), text: 'Passiamo al prossimo nodo?' });
    await expect.poll(async () => (await chat()).nextStep?.proposal.kind).toBe('choose_node');
    const proposal = await chat();
    enqueue(explain({ kind: 'solido', quote: 'Allungo il braccio', message: 'A parità di momento serve meno forza.' }));
    await client.sendTutorMessage(projectId, { ...command, commandId: newCommandId(), teachBack: { ...teachBack, afterTurnId: proposal.turnId! } });
    await expect.poll(async () => (await chat()).entries.at(-1)?.text).toBe('Il passaggio torna: «Allungo il braccio».\n\nA parità di momento serve meno forza.');
    expect((await chat()).nextStep).toEqual(proposal.nextStep);
  } finally { gate.resolve(); await db.end(); await close(); }
}, 95_000);

it('non apre un allenamento durante il confronto anche se il progetto ha già una domanda di riserva', async () => {
  const { project, client, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  const ordinary = Promise.withResolvers<void>();
  const feedback = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, send } = await project('Allenamento e spiegazione');
    await send('Partiamo dal quadrato.', teach('Conta le caselle.'));
    await admit(db, projectId, 'a1', 'reserve');
    await admit(db, projectId, 'a1');
    const waiting = () => client.getWaitingPractice(projectId, { sessionId });
    const lesson = send('Mostrami un caso.', { ...teach('Tre file di tre caselle.'), hold: ordinary.promise });
    await expect.poll(waiting).toEqual({ state: 'idle', available: true });
    ordinary.resolve();
    await lesson;
    const afterTurnId = (await client.getProject(projectId)).conversation!.turnId!;
    enqueue({ name: 'explain', args: { conceptId: 'decision', intent: 'critico', presentation: { kind: 'criterio' } }, hold: feedback.promise });
    const receipt = await client.sendTutorMessage(projectId, {
      sessionId, commandId: newCommandId(), expectedActivationVersion: 1, text: 'Conto le file e moltiplico per tre.',
      teachBack: { afterTurnId, conceptId: 'a', strategy: 'critico', critic: 'choice' },
    });
    expect(await waiting()).toEqual({ state: 'idle', available: false });
    await expect(client.waitingPractice(projectId, { sessionId, turnId: receipt.refs.turnId!, commandId: newCommandId(), action: 'open' })).rejects.toMatchObject({ status: 409 });
    feedback.resolve();
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.at(-1)?.teachBack).toMatchObject({ role: 'critico', move: 'criterio' });
  } finally { ordinary.resolve(); feedback.resolve(); await db.end(); await close(); }
}, 95_000);

it('ritenta il testo originale solo sul guasto indicato, non consuma la coda e non riparte dopo Ferma o un cambio di sezione', async () => {
  const { project, client, requests, enqueue, close } = await studyEnvironment();
  const gate = Promise.withResolvers<void>();
  const failing = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, send, begin } = await project('Il cerchio');
    await send('Da dove parto?', teach('Osserva il raggio.'));
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const base = { sessionId, expectedActivationVersion: 1 };
    const choice = { conceptId: 'a', strategy: 'spiega' as const, afterTurnId: (await chat()).turnId! };
    const command = { ...base, commandId: newCommandId(), text: 'Vorrei fare un esercizio.', teachBack: choice };
    enqueue({ ...missingRule, hold: failing.promise }, missingRule, missingRule);
    const failed = await client.sendTutorMessage(projectId, command);
    await begin('Che cosa rappresenta pi greco?');
    failing.resolve();
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('failed');
    await expect(client.retryTutor(projectId, { ...base, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    await expect(client.retryTutor(projectId, { ...base, commandId: newCommandId(), failedTurnId: choice.afterTurnId })).rejects.toMatchObject({ status: 409 });
    const index = requests.length;
    enqueue(explain({ kind: 'mancante', message: 'Quale passaggio vuoi spiegare?' }), teach('È il rapporto fra circonferenza e diametro.'));
    const retry = { ...base, failedTurnId: failed.refs.turnId!, commandId: newCommandId() };
    const receipt = await client.retryTutor(projectId, retry);
    expect(await client.retryTutor(projectId, retry)).toEqual(receipt);
    await expect.poll(async () => (await chat()).entries.at(-1)?.text, { timeout: 20_000 }).toBe('È il rapporto fra circonferenza e diametro.');
    expect(requests[index]).toContain(command.text);
    expect(requests[index]).not.toContain('Che cosa rappresenta pi greco?');
    expect(requests[index + 1]).toContain('Che cosa rappresenta pi greco?');
    const delivered = await chat();
    expect(delivered.entries.filter((item) => item.teachBack).map((item) => item.teachBack)).toEqual([{ strategy: 'spiega' }, { entryId: failed.refs.entryId, role: 'spiega' }]);
    const pending = await send('Riprendo la leva.', ask);
    const afterQuestion = (await chat()).turnId!;
    const count = requests.length;
    enqueue({ ...explain({ kind: 'mancante', message: 'Da quale passaggio vuoi partire?' }), hold: gate.promise });
    const stopped = await client.sendTutorMessage(projectId, { ...command, commandId: newCommandId(), teachBack: { ...choice, afterTurnId: afterQuestion } });
    await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(count + 1);
    await client.stopTutor(projectId, { ...base, commandId: newCommandId(), turnId: stopped.refs.turnId! });
    gate.resolve();
    await expect(client.retryTutor(projectId, { ...base, commandId: newCommandId(), failedTurnId: stopped.refs.turnId! })).rejects.toMatchObject({ status: 409 });
    expect((await chat()).entries.find((entry) => entry.entryId === pending.entryId)?.open).toBe(true);
    const reply = { ...base, commandId: newCommandId(), text: 'La distanza è di due metri.', replyToEntryId: pending.entryId };
    // Only the Tutor's verdict closes the question: until then the learner can answer it again.
    const judged = teach('La distanza è misurata dal fulcro.');
    enqueue({ ...judged, args: { ...judged.args, previousAnswer: 'correct' } });
    await client.sendTutorMessage(projectId, reply);
    await expect.poll(async () => (await chat()).entries.at(-1)?.text).toBe('La distanza è misurata dal fulcro.');
    await expect(client.sendTutorMessage(projectId, { ...reply, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    const last = (await chat()).turnId!;
    for (const nodeId of ['b', 'a']) {
      const { focus } = await client.getProject(projectId);
      await client.activateSession(projectId, { nodeId, commandId: newCommandId(), expectedActivationVersion: focus.activationVersion });
    }
    const current = (await client.getProject(projectId)).focus;
    await expect(client.sendTutorMessage(projectId, { ...command, commandId: newCommandId(), expectedActivationVersion: current.activationVersion, teachBack: { ...choice, afterTurnId: last } })).rejects.toMatchObject({ status: 409 });
    expect((await chat()).entries.some((entry) => entry.text.includes('Da quale passaggio vuoi partire?'))).toBe(false);
  } finally { gate.resolve(); failing.resolve(); await close(); }
}, 95_000);

it('rifiuta il confronto durante la prova senza consegnarlo più tardi', async () => {
  const { project, client, environment, requests, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, begin, send } = await project('Percentuali');
    await send('Iniziamo', teach('Prendi dieci parti su cento.'));
    await admit(db, projectId, 'a1');
    await begin('Vorrei fare un esercizio.', exercise);
    await expect.poll(async () => (await client.getProject(projectId)).exercises?.some((item) => item.phase === 'awaiting_answer'), { timeout: 20_000 }).toBe(true);
    const chat = (await client.getProject(projectId)).conversation!;
    const before = requests.length;
    await expect(client.sendTutorMessage(projectId, { sessionId, expectedActivationVersion: 1, commandId: newCommandId(), text: 'Provo una regola', teachBack: { conceptId: 'a', afterTurnId: chat.turnId! } })).rejects.toMatchObject({ status: 409 });
    expect(requests).toHaveLength(before);
    expect((await client.getProject(projectId)).conversation!.entries).toEqual(chat.entries);
  } finally { await db.end(); await close(); }
}, 95_000);
