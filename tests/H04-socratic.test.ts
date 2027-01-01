import { expect, it } from 'vitest';
import { createDatabase, probeExerciseAdministration, readSummarySources } from '../packages/db/src/index';
import { newCommandId } from '../packages/sdk/src/index';
import { tutorRequestContext } from '../packages/testing/src/tutor-requests';
import { admit, recordStudyOutcome, teach } from './fixtures/adaptive';
import { studyEnvironment } from './fixtures/study';

const question = 'Perché una replica può dare il vecchio saldo?';
const options = ['Ha applicato la modifica.', 'Sta ancora leggendo il registro.'];
const ask = { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, question, response: { kind: 'choice', options } } };
const answer = 'La replica non ha ancora applicato la modifica.';
const reason = 'Il primario può confermare la scrittura prima che la copia sia aggiornata.';
const direct = (conceptId: string) => ({ name: 'explain', args: { conceptId, intent: 'socratic', presentation: { answer, reason } } });

it('spiega la domanda scelta, non assegna evidenze, non inoltra la storia e non consuma la risposta successiva', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Repliche asincrone');
    const selected = await send('Messaggio privato precedente', ask);
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const before = await chat();
    const command = { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Spiegami la domanda selezionata.',
      teachBack: { afterTurnId: before.turnId!, conceptId: 'a', strategy: 'socratic' as const, point: { questionEntryId: selected.entryId } } };
    const explain = () => client.sendTutorMessage(projectId, command);
    const start = requests.length;
    for (const text of ['a\nb', 'x'.repeat(201)]) await expect(client.sendTutorMessage(projectId, { ...command, commandId: newCommandId(), text })).rejects.toMatchObject({ status: 400 });
    await expect(client.sendTutorMessage(projectId, { ...command, commandId: newCommandId(), replyToEntryId: selected.entryId })).rejects.toMatchObject({ status: 400 });
    await expect(client.sendTutorMessage(projectId, { ...command, commandId: newCommandId(), text: 'Beta',
      teachBack: { ...command.teachBack, point: 'node' } })).rejects.toMatchObject({ status: 400 });
    for (const questionEntryId of [newCommandId(), before.entries[0]!.entryId]) {
      await expect(client.sendTutorMessage(projectId, { ...command, commandId: newCommandId(), teachBack: { ...command.teachBack, point: { questionEntryId } } })).rejects.toMatchObject({ status: 409 });
    }
    expect(requests).toHaveLength(start);
    enqueue(ask, { name: 'explain', args: { ...direct('a').args, previousAnswer: 'correct' } }, direct('a'));
    const [receipt, duplicate] = await Promise.all([explain(), explain()]);
    expect(duplicate).toEqual(receipt);
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('idle');
    const after = await chat();
    expect(requests).toHaveLength(start + 3);
    expect(tutorRequestContext(requests[start]!)).toEqual({ title: 'Alfa', conceptId: 'a', text: question, options });
    expect(requests.slice(start).join('')).not.toContain('Messaggio privato precedente');
    expect(after.entries.slice(before.entries.length).map((e) => [e.text, e.teachBack, e.replyToEntryId])).toEqual([
      [command.text, { strategy: 'socratic', point: { questionEntryId: selected.entryId } }, undefined],
      [`${answer}\n\n${reason}`, { entryId: receipt.refs.entryId, role: 'socratic', conceptId: 'a', questionSeq: selected.seq }, undefined],
    ]);
    expect(after.entries.find((e) => e.entryId === selected.entryId)).toMatchObject({ open: true, options });
    expect((await db.query('SELECT covered_target_ids, question, question_outcome FROM tutor_entries WHERE id=$1', [after.entries.at(-1)!.entryId])).rows)
      .toEqual([{ covered_target_ids: [], question: null, question_outcome: null }]);
    expect((await db.query('SELECT 1 FROM exercise_evidences WHERE project_id=$1', [projectId])).rowCount).toBe(0);
    expect((await readSummarySources(db, { projectId, sessionId, afterSeq: 0 })).map((entry) => entry.entryId)).toEqual(before.entries.map((entry) => entry.entryId));
    expect(await explain()).toEqual(receipt);
    await expect(client.sendTutorMessage(projectId, { ...command, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    const now = requests.length;
    const topic = { ...command, commandId: newCommandId(), text: 'Beta', teachBack: { conceptId: 'a', strategy: 'socratic' as const, point: 'topic' as const, afterTurnId: after.turnId! } };
    enqueue(direct('a'), direct('b'));
    await client.sendTutorMessage(projectId, topic);
    await expect.poll(async () => (await chat()).entries.at(-1)?.teachBack).toMatchObject({ role: 'socratic', conceptId: 'b' });
    expect(tutorRequestContext(requests[now]!)).toEqual({ conceptId: 'b', title: 'Beta', text: 'Beta' });
    expect(requests[now]).not.toContain(question);
    expect(requests).toHaveLength(now + 2);
    expect((await client.getProject(projectId)).focus.activeSessionId).toBe(sessionId);
    enqueue(teach('La copia si aggiorna in un secondo momento.'));
    await client.sendTutorMessage(projectId, { sessionId, commandId: newCommandId(), expectedActivationVersion: 1, text: options[1]!, replyToEntryId: selected.entryId, selectedOption: true });
    await expect.poll(async () => (await chat()).status).toBe('idle');
    const replied = await chat();
    expect(replied.entries.at(-2)?.replyToEntryId).toEqual(selected.entryId);
    await expect(client.sendTutorMessage(projectId, { ...command, commandId: newCommandId(), teachBack: { ...command.teachBack, afterTurnId: replied.turnId! } })).rejects.toMatchObject({ status: 409 });
  } finally { await db.end(); await close(); }
}, 95_000);

it('rifiuta nuova spiegazione e riprova durante la valutazione, poi riprende la domanda sul suo nodo, non su quello attivo', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send, begin } = await project('Ripasso di Beta in Alfa');
    const selected = await send('Ripasso', ask);
    await db.query("UPDATE tutor_entries SET question_node_id='b' WHERE id=$1", [selected.entryId]);
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const base = { sessionId, expectedActivationVersion: 1 };
    const command = { ...base, commandId: newCommandId(), text: 'Spiegami la domanda selezionata.',
      teachBack: { conceptId: 'a', strategy: 'socratic' as const, afterTurnId: (await chat()).turnId!, point: { questionEntryId: selected.entryId } } };
    const run = async (kind: 'test_out' | 'pretest', action: () => Promise<unknown>) => {
      const id = newCommandId();
      await db.query(`INSERT INTO assessment_runs(id,project_id,kind,concept_id,status,started_at,question_limit) VALUES ($1,$2,$3,$4,'running',now(),$5)`,
        [id, projectId, kind, kind === 'test_out' ? 'b' : null, kind === 'pretest' ? 3 : null]);
      const before = requests.length;
      await expect(action()).rejects.toMatchObject({ status: 409, details: { conflictType: 'exercise_answer_required' } });
      expect(requests).toHaveLength(before);
      await db.query("UPDATE assessment_runs SET status='concluded', conclusion_reason='stopped', concluded_at=now() WHERE id=$1", [id]);
    };
    await run('pretest', () => client.sendTutorMessage(projectId, { ...command, commandId: newCommandId() }));
    enqueue(ask, ask, ask);
    const failed = await client.sendTutorMessage(projectId, command);
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('failed');
    const retry = { ...base, failedTurnId: failed.refs.turnId!, commandId: newCommandId() };
    await run('test_out', () => client.retryTutor(projectId, { ...retry, commandId: newCommandId() }));
    enqueue(direct('b'));
    await client.retryTutor(projectId, retry);
    await expect.poll(async () => (await chat()).entries.at(-1)?.teachBack).toMatchObject({ role: 'socratic', conceptId: 'b', questionSeq: selected.seq });
    expect(tutorRequestContext(requests.at(-1)!)).toEqual({ title: 'Beta', conceptId: 'b', text: question, options });
    expect((await chat()).entries.filter((item) => item.text === command.text)).toHaveLength(1);
    await send('Dammi un esempio.', teach('Conto le caselle.'));
    await admit(db, projectId, 'a1');
    await begin('Vorrei fare un esercizio.', { name: 'exercise', args: { conceptId: 'a', knowledgeTarget: 'a1', intent: 'Verificare', presentation: { message: 'Prova sul quadrato.' } } });
    await expect.poll(async () => (await client.getProject(projectId)).exercises?.some((item) => item.phase === 'awaiting_answer'), { timeout: 20_000 }).toBe(true);
    const during = await chat();
    await expect(client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), text: 'Alfa',
      teachBack: { afterTurnId: during.turnId!, conceptId: 'a', strategy: 'socratic', point: 'topic' } })).rejects.toMatchObject({ status: 409 });
    expect((await chat()).entries).toEqual(during.entries);
  } finally { await db.end(); await close(); }
}, 95_000);

it('dopo due errori solo la spiegazione sul concetto interessato permette al Tutor di proporre un nuovo esercizio', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Distinguere due concetti');
    const title = 'Spiegami il concetto attuale.';
    await db.query(`UPDATE project_roadmaps SET proposal=jsonb_set(proposal,'{concepts,1,title}',to_jsonb($2::text))
      WHERE project_id=$1 AND status='approved' AND proposal#>>'{concepts,1,id}'='b'`, [projectId, title]);
    const { account_id: accountId, created_at: start } = (await db.query('SELECT account_id, created_at FROM projects WHERE id=$1', [projectId])).rows[0];
    for (const target of ['a1', 'b1']) {
      for (const days of [2, 1]) await recordStudyOutcome(db, projectId, accountId, target, new Date(start.getTime() - days * 86_400_000), 'recall', false);
      await admit(db, projectId, target, 'recall');
    }
    const probe = (conceptId: string) => probeExerciseAdministration(db, {
      projectId, accountId, sessionId, conceptId, targetId: `${conceptId}1`, level: 2, alreadyKnown: true, now: new Date(),
    });
    const blocked = { available: false, reason: 'persistent_error' };
    await send('Partiamo da qui.', ask);
    expect(await probe('a')).toEqual(blocked);
    expect(await probe('b')).toEqual(blocked);
    const chat = async () => (await client.getProject(projectId)).conversation!;
    enqueue(direct('a'));
    await client.sendTutorMessage(projectId, {
      commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Come si tempera il cioccolato?',
      teachBack: { afterTurnId: (await chat()).turnId!, conceptId: 'a', strategy: 'socratic', point: 'topic' },
    });
    await expect.poll(async () => (await chat()).entries.at(-1)?.teachBack).toMatchObject({ role: 'socratic', conceptId: null });
    expect(await probe('a')).toEqual(blocked);
    expect(await probe('b')).toEqual(blocked);
    enqueue(direct('b'));
    await client.sendTutorMessage(projectId, {
      commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: title,
      teachBack: { afterTurnId: (await chat()).turnId!, conceptId: 'a', strategy: 'socratic', point: 'topic' },
    });
    await expect.poll(async () => (await chat()).entries.at(-1)?.teachBack).toMatchObject({ role: 'socratic', conceptId: 'b' });
    expect(tutorRequestContext(requests.at(-1)!)).toMatchObject({ conceptId: 'b', title, text: title });
    expect(await probe('b')).toEqual({ available: true });
    expect(await probe('a')).toEqual(blocked);
    enqueue(direct('a'));
    await client.sendTutorMessage(projectId, {
      commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: title,
      teachBack: { afterTurnId: (await chat()).turnId!, conceptId: 'a', strategy: 'socratic', point: 'node' },
    });
    await expect.poll(async () => (await chat()).entries.at(-1)?.teachBack).toMatchObject({ role: 'socratic', conceptId: 'a' });
    expect(tutorRequestContext(requests.at(-1)!)).toMatchObject({ conceptId: 'a', title: 'Alfa', text: title });
    expect(await probe('a')).toEqual({ available: true });
  } finally { await db.end(); await close(); }
}, 95_000);

it.each([
  { restart: false, assessment: true, valid: false },
  { restart: false, assessment: true, valid: true },
  { restart: true, assessment: true, valid: true },
  { restart: true, assessment: false, valid: true },
])('consegna l’aiuto una sola volta e solo fuori dalla prova (riavvio $restart, prova $assessment, risposta valida $valid)', async ({ restart, assessment, valid }) => {
  const { project, connect, requests, environment, enqueue, close } = await studyEnvironment();
  let client = connect();
  const db = createDatabase(environment.databaseUrl).pool;
  const hold = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, send } = await project('Prova concorrente');
    await admit(db, projectId, 'b1', 'recall');
    await send('Partiamo.', ask);
    const chat = async () => (await client.getProject(projectId)).conversation!;
    enqueue({ ...(valid ? direct('b') : ask), hold: hold.promise });
    const receipt = await client.sendTutorMessage(projectId, {
      commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Beta',
      teachBack: { afterTurnId: (await chat()).turnId!, conceptId: 'a', strategy: 'socratic', point: 'topic' },
    });
    await expect.poll(() => requests.length, { timeout: 20_000 }).toBe(2);
    if (assessment) await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'b' });
    const during = await client.getProject(projectId);
    if (assessment) {
      expect(during.testOut?.status).toBe('running');
      expect(during.exercises?.some((item) => item.phase === 'awaiting_answer')).toBe(true);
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
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe(assessment ? 'failed' : 'idle');
    const entries = (await chat()).entries;
    expect(entries.slice(during.conversation!.entries.length)).toEqual(assessment ? [] : [
      expect.objectContaining({ text: `${answer}\n\n${reason}`, teachBack: { entryId: receipt.refs.entryId, role: 'socratic', conceptId: 'b' } }),
    ]);
    expect(entries.filter((entry) => entry.author === 'tutor' && entry.text.includes(answer))).toHaveLength(assessment ? 0 : 1);
    if (assessment) expect((await client.getProject(projectId)).testOut?.status).toBe('running');
    expect(requests).toHaveLength(2);
  } finally { hold.resolve(); await db.end(); await close(); }
}, 120_000);
