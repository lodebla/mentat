import { expect, it } from 'vitest';
import { HINT_REQUEST_MESSAGE } from '../packages/contract/src/index';
import { createDatabase, listSessions, probeExerciseAdministration, readConversation, readHistory, readSummarySources, searchHistory } from '../packages/db/src/index';
import { dataExportCategories } from '../packages/db/src/data-export-categories';
import { readLimits } from '../packages/instance/src/limits';
import { newCommandId } from '../packages/sdk/src/index';
import { tutorRequestContext } from '../packages/testing/src/tutor-requests';
import { admit, recordStudyOutcome, teach } from './fixtures/adaptive';
import { challengeAnswer, challengeSource } from './fixtures/challenge';
import { contrastAnswer } from './fixtures/contrast';
import { studyEnvironment } from './fixtures/study';
import { workedAnswer } from './fixtures/worked-example';

const question = 'Quando è visibile una scrittura?';
const ask = { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, question, response: { kind: 'free_text' } } };
const { counterexample, rule, ...cases } = contrastAnswer.args.example;
const duplicateCases = { ...contrastAnswer, args: { ...contrastAnswer.args, example: { ...contrastAnswer.args.example, caseB: cases.caseA } } };

it('separa il confronto dalla domanda aperta e svela solo quando richiesto, una volta', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Repliche asincrone');
    const source = await send('Messaggio da non riportare', { ...ask, args: { ...ask.args, targetIds: ['a1'] } });
    const base = { sessionId, expectedActivationVersion: 1 };
    const command = { ...base, commandId: newCommandId(), choice: 'contrast' as const, entryId: source.entryId, topic: 'latenza' };
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const ordinary = (await chat()).entries.map((entry) => entry.entryId);
    await expect(client.rephraseTutorEntry(projectId, { ...command, guided: true })).rejects.toMatchObject({ status: 400 });
    const start = requests.length;
    enqueue(duplicateCases, workedAnswer, contrastAnswer);
    const compare = () => client.rephraseTutorEntry(projectId, command);
    const [receipt, duplicate] = await Promise.all([compare(), compare()]);
    expect(duplicate).toEqual(receipt);
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('idle');
    const before = await chat();
    expect(requests.slice(start)).toHaveLength(3);
    expect(tutorRequestContext(requests[start]!)).toEqual({ conceptId: 'a', source: question, request: '↻ confronta due casi: latenza' });
    expect(requests.slice(start).join('')).not.toContain('Messaggio da non riportare');
    expect(before.entries.filter((entry) => entry.choice === 'contrast')).toHaveLength(1);
    const answer = before.entries.at(-1)!;
    const entryId = answer.entryId;
    expect(answer).toMatchObject({ action: 'explain', text: cases.situation, rephraseOf: source.entryId, rephraseRequestSeq: receipt.seq });
    expect(answer.example).toEqual({ phase: 'contrast', ...cases });
    expect(JSON.stringify(before)).not.toContain(rule);
    expect(JSON.stringify(before)).not.toContain('counterexample');
    const page = async () => (await client.getConversationPage(projectId, { sessionId, before: answer.seq + 1, limit: 1 })).entries[0]?.example;
    expect(await page()).toEqual(answer.example);
    await expect(client.rephraseTutorEntry(projectId, { ...base, commandId: newCommandId(), choice: 'shorter', entryId })).rejects.toMatchObject({ status: 404 });
    for (const invalid of [cases, { ...cases, rule }, { ...cases, rule, counterexample: null }, { ...cases, rule, counterexample: 'C' }, workedAnswer.args.example]) {
      await expect(db.query('UPDATE tutor_entries SET worked_example=$1 WHERE id=$2', [invalid, entryId])).rejects.toMatchObject({ code: '23514' });
    }
    await expect(db.query("UPDATE tutor_entries SET example_phase='review' WHERE id=$1", [entryId])).rejects.toMatchObject({ code: '23514' });
    const reveal = { ...base, commandId: newCommandId(), entryId, part: 'contrast' as const };
    for (const part of ['completion', 'independent'] as const) {
      await expect(client.revealExample(projectId, { ...reveal, part })).rejects.toMatchObject({ status: 409, details: { conflictType: 'activity_changed' } });
    }
    await expect(client.revealExample(projectId, { ...reveal, expectedActivationVersion: 2 })).rejects.toMatchObject({ status: 409 });
    await expect(client.revealExample(projectId, { ...reveal, entryId: source.entryId })).rejects.toMatchObject({ status: 404 });
    expect(await page()).toEqual(answer.example);
    const show = () => client.revealExample(projectId, reveal);
    const [first, retried] = await Promise.all([show(), show()]);
    expect(retried).toEqual(first);
    await expect(client.revealExample(projectId, { ...reveal, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    expect(await page()).toEqual({ phase: 'compared', ...cases, counterexample, rule });
    const after = await chat();
    expect(after.entries).toHaveLength(before.entries.length);
    expect(after.entries.at(-1)?.example).toEqual(await page());
    expect(after.entries.find((entry) => entry.entryId === source.entryId)?.open).toBe(true);
    expect((await client.getPersonalDashboard({ projectId })).experience.feedback.rephrase).toBe(0);
    expect((await db.query('SELECT covered_target_ids, question, question_outcome FROM tutor_entries WHERE id=$1', [entryId])).rows)
      .toEqual([{ covered_target_ids: [], question: null, question_outcome: null }]);
    expect((await db.query('SELECT 1 FROM exercise_evidences WHERE project_id=$1', [projectId])).rowCount).toBe(0);
    expect(requests).toHaveLength(start + 3);
    const accountId = (await db.query('SELECT account_id FROM projects WHERE id=$1', [projectId])).rows[0].account_id;
    const caller = { projectId, accountId, limits: readLimits().history };
    for (const scope of [sessionId, null]) {
      const sources = await readSummarySources(db, { projectId, sessionId: scope, afterSeq: 0 });
      expect(sources.map((entry) => entry.entryId)).toEqual(ordinary);
    }
    const history = await readHistory(db, caller, { sessionId });
    if ('error' in history) throw new Error(history.error);
    expect(history.items.map((entry) => entry.entryId)).toEqual(ordinary);
    expect(await listSessions(db, caller, {})).toMatchObject({ sessions: [{ sessionId, messages: ordinary.length }] });
    expect(await searchHistory(db, caller, { query: 'latenza' })).toEqual({ results: [] });
    const context = JSON.stringify(await readConversation(db, projectId, sessionId, 'all'));
    for (const text of [cases.situation, rule, command.topic]) expect(context).not.toContain(text);
    enqueue(teach('La replica mostra il nuovo valore dopo aver applicato la scrittura.'));
    await client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), replyToEntryId: source.entryId, text: 'Quando termina il ritardo.' });
    await expect.poll(async () => (await chat()).status).toBe('idle');
    expect((await chat()).entries.at(-2)?.replyToEntryId).toBe(source.entryId);
    for (const text of [cases.situation, rule, command.topic, 'confronta due casi']) expect(requests.at(-1)).not.toContain(text);
    expect(tutorRequestContext(requests.at(-1)!)).toMatchObject({
      messaggiSenzaProva: 1,
      mappa: expect.arrayContaining([expect.objectContaining({ id: 'a', obiettivi: expect.arrayContaining([expect.objectContaining({ id: 'a1', domandeDiFila: 1 })]) })]),
    });
  } finally { await db.end(); await close(); }
}, 95_000);

it('un confronto non consuma la risposta che il Tutor non è riuscito a valutare', async () => {
  const { project, client, requests, enqueue, close } = await studyEnvironment();
  try {
    const { projectId, sessionId, send, begin } = await project('Ripresa dopo una risposta');
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const source = await send('Partiamo.', ask);
    const invalid = { name: 'explain', args: {} };
    const answer = 'Dopo che la replica applica la scrittura.';
    await begin(answer, invalid, invalid, invalid);
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('failed');
    enqueue(contrastAnswer);
    await client.rephraseTutorEntry(projectId, {
      sessionId, expectedActivationVersion: 1, entryId: source.entryId, choice: 'contrast', commandId: newCommandId(),
    });
    await expect.poll(async () => (await chat()).entries.at(-1)?.example?.phase, { timeout: 20_000 }).toBe('contrast');
    const feedback = teach('Esatto, ricevere e applicare sono due operazioni diverse.');
    const start = requests.length;
    await send(HINT_REQUEST_MESSAGE, { ...feedback, args: { ...feedback.args, previousAnswer: 'correct' } });
    expect(tutorRequestContext(requests[start]!)).toMatchObject({
      domandaAperta: { seq: source.seq, domanda: question, rispostaOra: true },
    });
    expect(requests[start]).toContain(answer);
    expect(requests[start]).not.toContain(cases.situation);
    await send('Proseguiamo.', teach('Passiamo alla lettura.'));
    expect(tutorRequestContext(requests.at(-1)!)).toMatchObject({ domandeRisolte: [{ seq: source.seq, domanda: question }] });
    expect((await chat()).entries.filter((entry) => entry.text === answer)).toHaveLength(1);
  } finally { await close(); }
}, 95_000);

it('un confronto non azzera il livello degli indizi', async () => {
  const { project, client, enqueue, close } = await studyEnvironment();
  try {
    const { projectId, sessionId, send } = await project('Indizi sulle repliche');
    const source = await send('Partiamo da qui.', ask);
    await send(HINT_REQUEST_MESSAGE, teach('Pensa alla coda.'));
    expect((await client.getStudyCoach(projectId)).active?.guidance.hintLevel).toBe(1);
    enqueue(contrastAnswer);
    await client.rephraseTutorEntry(projectId, { sessionId, expectedActivationVersion: 1, entryId: source.entryId, choice: 'contrast', commandId: newCommandId() });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.at(-1)?.example?.phase).toBe('contrast');
    await send(HINT_REQUEST_MESSAGE, teach('Cerca quale modifica è già applicata.'));
    expect((await client.getStudyCoach(projectId)).active?.guidance.hintLevel).toBe(2);
  } finally { await close(); }
}, 95_000);

it('mantiene il confronto isolato dopo un rifiuto e lo sospende durante la prova', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Recuperare il confronto');
    const source = await send('Fammi una domanda.', ask);
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const base = { sessionId, expectedActivationVersion: 1 };
    const request = { ...base, commandId: newCommandId(), choice: 'contrast' as const, entryId: source.entryId };
    enqueue(duplicateCases, duplicateCases, duplicateCases);
    const failed = await client.rephraseTutorEntry(projectId, request);
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('failed');
    expect(JSON.stringify(await chat())).not.toContain(rule);
    const retry = { ...base, failedTurnId: failed.refs.turnId!, commandId: newCommandId() };
    const blocked = async (sendCommand: () => Promise<unknown>) => {
      const testId = newCommandId();
      await db.query(`INSERT INTO assessment_runs(id,project_id,kind,status,started_at,question_limit) VALUES ($1,$2,'pretest','running',now(),3)`, [testId, projectId]);
      const count = requests.length;
      await expect(sendCommand()).rejects.toMatchObject({ status: 409, details: { conflictType: 'exercise_answer_required' } });
      expect(requests).toHaveLength(count);
      await db.query("UPDATE assessment_runs SET status='concluded', conclusion_reason='stopped', concluded_at=now() WHERE id=$1", [testId]);
    };
    await blocked(() => client.retryTutor(projectId, retry));
    enqueue(contrastAnswer);
    await client.retryTutor(projectId, retry);
    await expect.poll(async () => (await chat()).entries.at(-1)?.example?.phase).toBe('contrast');
    const before = await chat();
    expect(before.entries.filter((e) => e.choice === 'contrast')).toHaveLength(1);
    const reveal = { ...base, commandId: newCommandId(), entryId: before.entries.at(-1)!.entryId, part: 'contrast' as const };
    await blocked(() => client.revealExample(projectId, reveal));
    expect((await chat()).entries.at(-1)?.example).toEqual({ phase: 'contrast', ...cases });
    await client.revealExample(projectId, reveal);
    expect((await chat()).entries.at(-1)?.example).toEqual({ phase: 'compared', ...cases, rule, counterexample });
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'a', newChat: true });
    const current = (await client.getProject(projectId)).focus;
    await expect(client.rephraseTutorEntry(projectId, { ...request, commandId: newCommandId(), sessionId: current.activeSessionId!, expectedActivationVersion: current.activationVersion }))
      .rejects.toMatchObject({ status: 404 });
  } finally { await db.end(); await close(); }
}, 95_000);

it.each([true, false])('una prova impedisce consegna e correzioni successive (risposta valida %s)', async (valid) => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  const hold = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, send } = await project('Studio e prova concorrenti');
    const source = await send('Fammi una domanda.', ask);
    await admit(db, projectId, 'b1', 'recall');
    const request = () => client.rephraseTutorEntry(projectId, { sessionId, expectedActivationVersion: 1, entryId: source.entryId, choice: 'contrast', commandId: newCommandId() });
    enqueue({ ...(valid ? contrastAnswer : duplicateCases), hold: hold.promise });
    await request();
    await expect.poll(() => requests.length, { timeout: 20_000 }).toBe(2);
    await expect(request()).rejects.toMatchObject({ status: 409, details: { conflictType: 'tutor_turn_active' } });
    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'b' });
    expect((await client.getProject(projectId)).testOut?.status).toBe('running');
    hold.resolve();
    const chat = async () => (await client.getProject(projectId)).conversation!;
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('failed');
    await expect(request()).rejects.toMatchObject({ status: 409, details: { conflictType: 'exercise_answer_required' } });
    const after = await chat();
    expect(after.entries.filter((e) => e.choice === 'contrast')).toHaveLength(1);
    expect(after.entries.some((e) => e.example)).toBe(false);
    expect(JSON.stringify(after)).not.toContain(cases.situation);
    expect(JSON.stringify(after)).not.toContain(rule);
    expect(requests).toHaveLength(2);
  } finally { hold.resolve(); await db.end(); await close(); }
}, 95_000);

it('non sostituisce il passo proposto e non sblocca esercizi dopo due errori', async () => {
  const { project, client, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Distinguere due letture');
    const { account_id: accountId, created_at: start } = (await db.query('SELECT account_id, created_at FROM projects WHERE id=$1', [projectId])).rows[0];
    for (const days of [2, 1]) await recordStudyOutcome(db, projectId, accountId, 'a1', new Date(start.getTime() - days * 86_400_000), 'recall', false);
    await admit(db, projectId, 'a1', 'recall');
    const probe = () => probeExerciseAdministration(db, {
      projectId, accountId, sessionId, conceptId: 'a', targetId: 'a1', level: 2, alreadyKnown: true, now: new Date(),
    });
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const source = await send('Partiamo da qui.', ask);
    const base = { sessionId, expectedActivationVersion: 1 };
    await client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), text: 'Passiamo al prossimo nodo?' });
    await expect.poll(async () => (await chat()).nextStep?.proposal.kind).toBe('choose_node');
    const proposal = (await chat()).nextStep;
    const blocked = { available: false, reason: 'persistent_error' };
    expect(await probe()).toEqual(blocked);
    enqueue(contrastAnswer);
    await client.rephraseTutorEntry(projectId, { ...base, commandId: newCommandId(), entryId: source.entryId, choice: 'contrast' });
    await expect.poll(async () => (await chat()).entries.at(-1)?.example?.phase).toBe('contrast');
    const before = await chat();
    expect(before.nextStep).toEqual(proposal);
    expect(await probe()).toEqual(blocked);
    await client.revealExample(projectId, { ...base, commandId: newCommandId(), entryId: before.entries.at(-1)!.entryId, part: 'contrast' });
    expect((await chat()).nextStep).toEqual(proposal);
    expect(await probe()).toEqual(blocked);
    await send('Spiegami il ritardo.', teach('La replica legge il nuovo valore dopo aver applicato la scrittura.'));
    expect((await chat()).nextStep).toBeUndefined();
    expect(await probe()).toEqual({ available: true });
  } finally { await db.end(); await close(); }
}, 95_000);

it('il Markdown della sessione include i casi mostrati, ma non le soluzioni ancora chiuse', async () => {
  const { project, client, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Esempi nella conversazione');
    const source = await send('Partiamo.', teach(challengeSource));
    const base = { sessionId, expectedActivationVersion: 1 };
    const accountId = (await db.query('SELECT account_id FROM projects WHERE id=$1', [projectId])).rows[0].account_id;
    const sessions = dataExportCategories().find((category) => category.id === 'sessions')!;
    async function markdown() {
      const connection = await db.connect();
      try {
        await connection.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        let text = '';
        for await (const file of sessions.files!({ client: connection, accountId })) {
          if (file.path.at(-1) === sessionId + '.md') for await (const chunk of file.chunks) text += chunk.toString();
        }
        return text;
      } finally { await connection.query('ROLLBACK'); connection.release(); }
    }
    const ids = new Map<string, string>();
    enqueue(workedAnswer, contrastAnswer, challengeAnswer);
    for (const choice of ['example', 'contrast', 'challenge'] as const) {
      await client.rephraseTutorEntry(projectId, { ...base, commandId: newCommandId(), entryId: source.entryId, choice,
        ...(choice === 'example' ? { guided: true as const } : {}) });
      const last = async () => (await client.getProject(projectId)).conversation!.entries.at(-1)!;
      await expect.poll(async () => (await last()).example?.phase).toBe(choice === 'example' ? 'completion' : choice);
      ids.set(choice, (await last()).entryId);
    }
    const { completion, independent } = workedAnswer.args.example;
    const { facts, decision, solution, connection, limit } = challengeAnswer.args.example;
    const before = await markdown();
    for (const shown of [completion.step, cases.claim, cases.caseA, cases.caseB, facts, decision]) expect(before).toContain(shown);
    for (const hidden of [completion.result, independent.step, independent.result, rule, solution, connection, limit]) expect(before).not.toContain(hidden);
    const reveal = (part: 'completion' | 'independent' | 'contrast' | 'challenge') => client.revealExample(projectId, {
      ...base, commandId: newCommandId(), entryId: ids.get(part === 'completion' || part === 'independent' ? 'example' : part)!, part,
    });
    await reveal('completion');
    const middle = await markdown();
    expect(middle).toContain(completion.result);
    expect(middle).toContain(independent.given);
    expect(middle).not.toContain(independent.result);
    expect(middle).not.toContain(independent.step);
    await reveal('independent');
    await reveal('contrast');
    await reveal('challenge');
    const after = await markdown();
    for (const shown of [independent.step, independent.result, 'Controesempio: B', rule, solution, connection, limit]) expect(after).toContain(shown);
  } finally { await db.end(); await close(); }
}, 95_000);
