import { expect, it } from 'vitest';
import { createDatabase, probeExerciseAdministration, readConversation } from '../packages/db/src/index';
import { newCommandId } from '../packages/sdk/src/index';
import { tutorRequestContext } from '../packages/testing/src/tutor-requests';
import { admit, recordStudyOutcome, teach } from './fixtures/adaptive';
import { studyEnvironment } from './fixtures/study';
import { workedAnswer } from './fixtures/worked-example';

const question = 'Quando la replica può mostrare la scrittura?';
const ask = { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, question, response: { kind: 'free_text' } } };
const { task, variable, worked, completion, independent } = workedAnswer.args.example;
const invalid = { ...workedAnswer, args: { ...workedAnswer.args, example: { ...workedAnswer.args.example, independent: { ...independent, given: '03,0 s' } } } };

it('separa gli aiuti dalla risposta, conserva ogni rivelazione e non anticipa la successiva', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Repliche asincrone');
    const message = 'Considera una scrittura in coda.';
    const options = ['Dopo averla applicata.', 'Appena la riceve il primario.'];
    const source = await send('Messaggio privato precedente', { name: 'ask', args: {
      ...ask.args, presentation: { message }, response: { kind: 'choice', options },
    } });
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const base = { sessionId, expectedActivationVersion: 1 };
    const request = { ...base, commandId: newCommandId(), choice: 'example' as const, guided: true as const, entryId: source.entryId, topic: 'latenza' };
    const start = requests.length;
    await expect(client.rephraseTutorEntry(projectId, { ...request, choice: 'diagram' })).rejects.toMatchObject({ status: 400 });
    enqueue(invalid, { ...workedAnswer, args: { ...workedAnswer.args, previousAnswer: 'correct' } }, workedAnswer);
    const askExample = () => client.rephraseTutorEntry(projectId, request);
    const [receipt, duplicate] = await Promise.all([askExample(), askExample()]);
    expect(duplicate).toEqual(receipt);
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('idle');
    const before = await chat();
    const example = before.entries.at(-1)!;
    expect(requests.slice(start)).toHaveLength(3);
    expect(tutorRequestContext(requests[start]!)).toEqual({ conceptId: 'a', source: [message, question, ...options].join('\n'), request: '↻ con un esempio: latenza' });
    expect(requests.slice(start).join('')).not.toContain('Messaggio privato precedente');
    expect(example).toMatchObject({ action: 'explain', rephraseOf: source.entryId, rephraseRequestSeq: receipt.seq });
    expect(example.text).toContain(worked.result);
    expect(example.example).toEqual({ phase: 'completion', task, variable, completion: { given: completion.given, step: completion.step } });
    expect(JSON.stringify(before)).not.toContain(completion.result);
    expect(JSON.stringify(before)).not.toContain(independent.step);
    expect(before.entries.find((e) => e.entryId === source.entryId)?.open).toBe(true);
    const entryId = example.entryId;
    const page = async () => (await client.getConversationPage(projectId, { sessionId, before: example.seq + 1, limit: 1 })).entries[0]?.example;
    expect(await page()).toEqual(example.example);
    const first = { ...base, commandId: newCommandId(), entryId, part: 'completion' as const };
    const second = { ...first, commandId: newCommandId(), part: 'independent' as const };
    await expect(client.revealExample(projectId, second)).rejects.toMatchObject({ status: 409 });
    await expect(client.revealExample(projectId, { ...first, entryId: source.entryId })).rejects.toMatchObject({ status: 404 });
    await expect(client.revealExample(projectId, { ...first, expectedActivationVersion: 2 })).rejects.toMatchObject({ status: 409 });
    const reveal = () => client.revealExample(projectId, first);
    const [one, again] = await Promise.all([reveal(), reveal()]);
    expect(again).toEqual(one);
    await expect(client.revealExample(projectId, { ...second, commandId: first.commandId })).rejects.toMatchObject({ status: 409 });
    await expect(client.revealExample(projectId, { ...first, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    expect(await page()).toEqual({ phase: 'practice', task, variable, completion, independent: { given: independent.given } });
    const middle = await chat();
    expect(JSON.stringify(middle)).not.toContain(independent.step);
    expect(JSON.stringify(middle)).not.toContain(independent.result);
    await client.revealExample(projectId, second);
    expect(await reveal()).toEqual(one);
    expect(await page()).toEqual({ phase: 'review', task, variable, completion, independent });
    const after = await chat();
    expect(after.entries).toHaveLength(before.entries.length);
    expect(after.entries.find((e) => e.entryId === source.entryId)?.open).toBe(true);
    expect(after.entries.at(-1)?.example).toEqual(await page());
    expect(JSON.stringify(await readConversation(db, projectId, sessionId, 'all'))).not.toContain(independent.result);
    expect(requests).toHaveLength(start + 3);
    expect((await db.query('SELECT covered_target_ids, question, question_outcome FROM tutor_entries WHERE id=$1', [entryId])).rows)
      .toEqual([{ covered_target_ids: [], question: null, question_outcome: null }]);
    expect((await db.query('SELECT 1 FROM exercise_evidences WHERE project_id=$1', [projectId])).rowCount).toBe(0);
    enqueue(teach('La replica applica la scrittura.'));
    await client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), replyToEntryId: source.entryId, text: 'Quando termina il ritardo.' });
    await expect.poll(async () => (await chat()).status).toBe('idle');
    expect((await chat()).entries.at(-2)?.replyToEntryId).toBe(source.entryId);
    expect(requests.at(-1)).not.toContain(independent.result);
  } finally { await db.end(); await close(); }
}, 95_000);

it('un esempio su un richiamo di Beta non sblocca gli esercizi di Alfa dopo due errori', async () => {
  const { project, client, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Ripasso di Beta in Alfa');
    const { account_id: accountId, created_at: start } = (await db.query('SELECT account_id, created_at FROM projects WHERE id=$1', [projectId])).rows[0];
    for (const days of [2, 1]) await recordStudyOutcome(db, projectId, accountId, 'a1', new Date(start.getTime() - days * 86_400_000), 'recall', false);
    await admit(db, projectId, 'a1', 'recall');
    const probe = () => probeExerciseAdministration(db, {
      projectId, accountId, sessionId, conceptId: 'a', targetId: 'a1', level: 2, alreadyKnown: true, now: new Date(),
    });
    const source = await send('Ripasso', ask);
    await db.query("UPDATE tutor_entries SET question_node_id='b' WHERE id=$1", [source.entryId]);
    const blocked = { available: false, reason: 'persistent_error' };
    expect(await probe()).toEqual(blocked);
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const example = async (entryId: string) => {
      enqueue(workedAnswer);
      const receipt = await client.rephraseTutorEntry(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1,
        choice: 'example', guided: true, entryId });
      await expect.poll(async () => (await chat()).entries.at(-1)?.rephraseRequestSeq).toBe(receipt.seq);
      return (await chat()).entries.at(-1)!.entryId;
    };
    const first = await example(source.entryId);
    expect(await probe()).toEqual(blocked);
    await example(first);
    expect(await probe()).toEqual(blocked);
    const local = await send('Torniamo ad Alfa.', ask);
    await example(local.entryId);
    expect(await probe()).toEqual({ available: true });
  } finally { await db.end(); await close(); }
}, 95_000);

it('blocca richiesta, riprova e rivelazione durante una prova e riparte senza duplicare la richiesta', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send, begin } = await project('Tempo di replica');
    const source = await send('Fammi una domanda.', ask);
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const base = { sessionId, expectedActivationVersion: 1 };
    const command = { ...base, commandId: newCommandId(), choice: 'example' as const, guided: true as const, entryId: source.entryId };
    async function blocked(kind: 'pretest' | 'test_out', action: () => Promise<unknown>) {
      const id = newCommandId();
      await db.query(`INSERT INTO assessment_runs(id,project_id,kind,concept_id,status,started_at,question_limit) VALUES ($1,$2,$3,$4,'running',now(),$5)`,
        [id, projectId, kind, kind === 'test_out' ? 'b' : null, kind === 'pretest' ? 3 : null]);
      const start = requests.length;
      await expect(action()).rejects.toMatchObject({ status: 409, details: { conflictType: 'exercise_answer_required' } });
      expect(requests).toHaveLength(start);
      await db.query("UPDATE assessment_runs SET status='concluded', conclusion_reason='stopped', concluded_at=now() WHERE id=$1", [id]);
    }
    await blocked('pretest', () => client.rephraseTutorEntry(projectId, command));
    enqueue(invalid, invalid, invalid);
    const failed = await client.rephraseTutorEntry(projectId, command);
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('failed');
    expect(JSON.stringify(await chat())).not.toContain(worked.result);
    const retry = { ...base, failedTurnId: failed.refs.turnId!, commandId: newCommandId() };
    await blocked('test_out', () => client.retryTutor(projectId, retry));
    enqueue(workedAnswer);
    await client.retryTutor(projectId, retry);
    await expect.poll(async () => (await chat()).entries.at(-1)?.example?.phase).toBe('completion');
    const before = await chat();
    expect(before.entries.filter((e) => e.choice === 'example')).toHaveLength(1);
    const reveal = () => client.revealExample(projectId, { ...base, commandId: newCommandId(), entryId: before.entries.at(-1)!.entryId, part: 'completion' });
    await blocked('pretest', reveal);
    await send('Come calcolo l’area del quadrato?', teach('Conto le caselle.'));
    await admit(db, projectId, 'a1');
    await begin('Vorrei fare un esercizio.', { name: 'exercise', args: { conceptId: 'a', knowledgeTarget: 'a1', intent: 'Verificare', presentation: { message: 'Prova sul quadrato.' } } });
    await expect.poll(async () => (await client.getProject(projectId)).exercises?.some((item) => item.phase === 'awaiting_answer'), { timeout: 20_000 }).toBe(true);
    await expect(reveal()).rejects.toMatchObject({ status: 409 });
    await expect(client.rephraseTutorEntry(projectId, { ...command, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    expect((await chat()).entries.find((e) => e.example)?.example?.phase).toBe('completion');
  } finally { await db.end(); await close(); }
}, 95_000);

it.each([true, false])('non svela il passaggio durante un test-out diretto senza sessione (in preparazione: %s)', async (preparing) => {
  const { project, client, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Test senza sessione');
    const source = await send('Fammi una domanda.', ask);
    enqueue(workedAnswer);
    const base = { sessionId, expectedActivationVersion: 1 };
    await client.rephraseTutorEntry(projectId, { ...base, commandId: newCommandId(), choice: 'example', guided: true, entryId: source.entryId });
    const example = async () => (await client.getProject(projectId)).conversation!.entries.find((entry) => entry.example);
    await expect.poll(async () => (await example())?.example?.phase).toBe('completion');
    const entryId = (await example())!.entryId;
    if (preparing) await environment.killWorkers();
    else await admit(db, projectId, 'b1', 'recall');
    const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'b1', testOut: true });
    if (preparing) {
      expect(receipt.status).toBe('accepted');
      const { rows } = await db.query(`SELECT administration_request FROM exercise_preparations
        WHERE project_id=$1 AND status='pending' AND administration_request->>'testOut'='true'`, [projectId]);
      expect(rows).toHaveLength(1);
      expect(rows[0].administration_request.sessionId).toBeFalsy();
      expect(rows[0].administration_request.assessmentRunId).toBeFalsy();
      expect((await db.query('SELECT 1 FROM exercise_administrations WHERE project_id=$1', [projectId])).rowCount).toBe(0);
    } else {
      await expect.poll(async () => (await db.query(`SELECT 1 FROM exercise_administrations WHERE project_id=$1
        AND session_id IS NULL AND assessment_run_id IS NULL AND evaluation_status='awaiting_answer'`, [projectId])).rowCount).toBe(1);
    }
    await expect(client.revealExample(projectId, { ...base, commandId: newCommandId(), entryId, part: 'completion' }))
      .rejects.toMatchObject({ status: 409, details: { conflictType: 'exercise_answer_required' } });
    expect((await example())?.example?.phase).toBe('completion');
  } finally { await db.end(); await close(); }
}, 95_000);

it('riprendere una chat non converte un esempio fallito in una riformulazione ordinaria', async () => {
  const { project, client, enqueue, requests, close } = await studyEnvironment();
  try {
    const { projectId, sessionId, send } = await project('Aiuto interrotto');
    const source = await send('Da dove comincio?', ask);
    enqueue(invalid, invalid, invalid);
    await client.rephraseTutorEntry(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1,
      choice: 'example', guided: true, entryId: source.entryId });
    const chat = async () => (await client.getProject(projectId)).conversation!;
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('failed');
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'a', newChat: true });
    const before = requests.length;
    enqueue({ name: 'explain', args: { conceptId: 'a', intent: 'Ripresa', presentation: { message: 'Riprendiamo dalla replica.' } } });
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'a', sessionId });
    await expect.poll(async () => (await chat()).entries.at(-1)?.text, { timeout: 20_000 }).toBe('Riprendiamo dalla replica.');
    expect(tutorRequestContext(requests[before]!)).not.toHaveProperty('richiesta_riformulazione');
    expect((await chat()).entries.at(-1)).not.toHaveProperty('rephraseOf');
    expect((await chat()).entries.filter((entry) => entry.example)).toEqual([]);
  } finally { await close(); }
}, 95_000);

it.each([
  { restart: false, assessment: true },
  { restart: true, assessment: true },
  { restart: true, assessment: false },
])('pubblica un solo esempio fuori dalla prova (riavvio $restart, prova $assessment)', async ({ restart, assessment }) => {
  const { project, connect, requests, environment, enqueue, close } = await studyEnvironment();
  let client = connect();
  const db = createDatabase(environment.databaseUrl).pool;
  const hold = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, send } = await project('Prova concorrente');
    await admit(db, projectId, 'b1', 'recall');
    const source = await send('Fammi una domanda.', ask);
    enqueue({ ...workedAnswer, hold: hold.promise });
    const command = { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, entryId: source.entryId, choice: 'example' as const, guided: true as const };
    const receipt = await client.rephraseTutorEntry(projectId, command);
    await expect.poll(() => requests.length, { timeout: 20_000 }).toBe(2);
    await expect(client.rephraseTutorEntry(projectId, { ...command, commandId: newCommandId() }))
      .rejects.toMatchObject({ status: 409, details: { conflictType: 'tutor_turn_active' } });
    if (assessment) {
      await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'b' });
      expect((await client.getProject(projectId)).testOut?.status).toBe('running');
    }
    if (restart) {
      const lock = await db.connect();
      try {
        await lock.query('BEGIN');
        await lock.query('SELECT 1 FROM projects WHERE id=$1 FOR UPDATE', [projectId]);
        hold.resolve();
        await expect.poll(async () => (await db.query(`SELECT 1 FROM provider_attempts
          WHERE tutor_turn_id=$1 AND validation='accepted' AND raw_output IS NOT NULL`, [receipt.refs.turnId])).rowCount).toBe(1);
        await environment.killWeb();
      } finally { await lock.query('ROLLBACK'); lock.release(); }
      await environment.restart();
      client = connect();
    } else hold.resolve();
    const chat = async () => (await client.getProject(projectId)).conversation!;
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe(assessment ? 'failed' : 'idle');
    const after = await chat();
    expect(after.entries.filter((entry) => entry.choice === 'example')).toHaveLength(1);
    const delivered = after.entries.filter((entry) => entry.example);
    if (assessment) {
      expect(delivered).toEqual([]);
      expect(JSON.stringify(after)).not.toContain(worked.result);
      expect((await client.getProject(projectId)).testOut?.status).toBe('running');
    } else {
      expect(delivered).toMatchObject([{ rephraseOf: source.entryId, example: { phase: 'completion' }, text: expect.stringContaining(worked.result) }]);
    }
    expect(JSON.stringify(after)).not.toContain(completion.result);
    expect(JSON.stringify(after)).not.toContain(independent.result);
    expect(requests).toHaveLength(2);
  } finally { hold.resolve(); await db.end(); await close(); }
}, 95_000);
