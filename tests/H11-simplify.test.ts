import { expect, it } from 'vitest';
import { createDatabase, readHistory, readSummarySources } from '../packages/db/src/index';
import { readLimits } from '../packages/instance/src/limits';
import { newCommandId } from '../packages/sdk/src/index';
import { tutorRequestContext } from '../packages/testing/src/tutor-requests';
import { admit, teach } from './fixtures/adaptive';
import { studyEnvironment } from './fixtures/study';

const question = 'Una replica restituisce il saldo aggiornato solo se ha già applicato la scrittura confermata dal primario. Quale lettura può mostrare il vecchio saldo?';
const options = ['La lettura sul primario dopo la conferma.', 'La lettura su una replica in ritardo.'];
const ask = { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question.replace('scrittura', '**scrit\u00adtura**') },
  question: 'Quale lettura può mostrare il vecchio saldo?', response: { kind: 'choice', options } } };
const simplified = 'La replica dà il saldo aggiornato solo se ha già applicato la scrittura confermata dal primario. La domanda chiede quale lettura può ancora dare il vecchio saldo.';
const altered = 'La replica dà il saldo aggiornato se ha già applicato la scrittura confermata dal primario. La domanda chiede quale lettura può ancora dare il vecchio saldo.';
const simplify = (message: string) => ({ name: 'explain', args: { conceptId: 'a', message } });
const limits = [expect.stringContaining('solo se ha già applicato la scrittura')];
const earlier = ['Messaggio da non riportare', 'Spiegazione precedente da non riportare.'];

it('semplifica la domanda aperta con il solo originale, corregge il limite perso e lascia la domanda da risolvere', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Repliche e saldi');
    await send(earlier[0]!, teach(earlier[1]!));
    const source = await send('Fammi una domanda.', ask);
    const base = { sessionId, expectedActivationVersion: 1 };
    const command = { ...base, commandId: newCommandId(), choice: 'simplify' as const, entryId: source.entryId, topic: 'il ruolo della replica' };
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const studyEntries = (await chat()).entries.map((entry) => entry.entryId);
    const start = requests.length;
    enqueue(simplify(altered), simplify(simplified));
    const open = () => client.rephraseTutorEntry(projectId, command);
    const [receipt, duplicate] = await Promise.all([open(), open()]);
    expect(duplicate).toEqual(receipt);
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('idle');
    expect(requests).toHaveLength(start + 2);
    expect(tutorRequestContext(requests[start]!)).toEqual({ conceptId: 'a', source: question, request: '↻ più semplice: il ruolo della replica', limits });
    for (const text of [...earlier, ...options]) expect(requests[start]).not.toContain(text);

    const after = await chat();
    const linked = after.entries.filter((entry) => entry.rephraseOf === source.entryId);
    expect(linked).toHaveLength(2);
    expect(linked[0]).toMatchObject({ author: 'learner', choice: 'simplify', text: '↻ più semplice: il ruolo della replica', seq: receipt.seq });
    const links = { simplified: true, rephraseOf: source.entryId, rephraseSourceSeq: source.seq, rephraseRequestSeq: receipt.seq };
    const answer = linked[1]!;
    expect(answer).toMatchObject({ author: 'tutor', action: 'explain', text: simplified, ...links });
    expect(answer.example).toBeUndefined();
    const page = await client.getConversationPage(projectId, { sessionId, before: answer.seq + 1, limit: 1 });
    expect(page.entries).toEqual([expect.objectContaining({ entryId: answer.entryId, ...links })]);
    const published = [JSON.stringify(after), JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100))];
    for (const text of published) expect(text).not.toContain(altered);

    expect(after.entries.find((entry) => entry.entryId === source.entryId)?.open).toBe(true);
    const rows = await db.query('SELECT id, covered_target_ids, question, question_outcome, worked_example FROM tutor_entries WHERE id = ANY($1)', [[source.entryId, answer.entryId]]);
    expect(rows.rows.find((row) => row.id === source.entryId)?.question_outcome).toBeNull();
    expect(rows.rows.find((row) => row.id === answer.entryId)).toMatchObject({ covered_target_ids: [], question: null, question_outcome: null, worked_example: null });
    expect((await db.query('SELECT 1 FROM exercise_evidences WHERE project_id=$1', [projectId])).rowCount).toBe(0);
    expect((await db.query('SELECT 1 FROM assessment_runs WHERE project_id=$1', [projectId])).rowCount).toBe(0);
    expect((await client.getPersonalDashboard({ projectId })).experience.feedback.rephrase).toBe(0);
    const accountId = (await db.query('SELECT account_id FROM projects WHERE id=$1', [projectId])).rows[0].account_id;
    const caller = { projectId, accountId, limits: readLimits().history };
    for (const scope of [sessionId, null]) {
      const sources = await readSummarySources(db, { projectId, sessionId: scope, afterSeq: 0 });
      expect(sources.map((entry) => entry.entryId)).toEqual(studyEntries);
    }
    const history = await readHistory(db, caller, { sessionId });
    if ('error' in history) throw new Error(history.error);
    expect(history.items.map((entry) => entry.entryId)).toEqual(studyEntries);

    const reply = requests.length;
    enqueue(teach('Giusto, la replica in ritardo non ha ancora la scrittura.'));
    await client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), replyToEntryId: source.entryId, text: options[1]! });
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('idle');
    expect(tutorRequestContext(requests[reply]!)).toMatchObject({ messaggiSenzaProva: 2, domandaAperta: { seq: source.seq } });
  } finally { await db.end(); await close(); }
}, 120_000);

it('semplificare un testo non rimuove il passo proposto e non conta come un altro passo', async () => {
  const { project, client, requests, enqueue, close } = await studyEnvironment();
  try {
    const { projectId, sessionId, send } = await project('Repliche e proposte');
    const source = await send('Partiamo da qui.', teach('La replica si aggiorna solo se riceve la scrittura.'));
    const command = { sessionId, expectedActivationVersion: 1 };
    const chat = async () => (await client.getProject(projectId)).conversation!;
    await client.sendTutorMessage(projectId, { ...command, commandId: newCommandId(), text: 'Passiamo al prossimo nodo?' });
    await expect.poll(async () => (await chat()).nextStep?.proposal.kind).toBe('choose_node');
    const proposal = (await chat()).nextStep;
    const clarification = 'La copia si aggiorna solo se riceve la scrittura.';
    enqueue(simplify(clarification));
    await client.rephraseTutorEntry(projectId, { ...command, commandId: newCommandId(), entryId: source.entryId, choice: 'simplify' });
    await expect.poll(async () => (await chat()).entries.at(-1)?.text).toBe(clarification);
    expect((await chat()).nextStep).toEqual(proposal);
    const next = requests.length;
    await send('Parliamo della scrittura.', teach('Il primario trasmette i dati alle copie.'));
    expect((await chat()).nextStep).toBeUndefined();
    const context = tutorRequestContext(requests[next]!);
    expect(JSON.stringify(context)).not.toContain(clarification);
  } finally { await close(); }
}, 120_000);

it('dopo tre risposte invalide riprende la stessa richiesta, ma non dopo il cambio di nodo', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Repliche in ritardo');
    const source = await send('Fammi una domanda.', ask);
    const base = { sessionId, expectedActivationVersion: 1 };
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const request = { ...base, choice: 'simplify' as const, entryId: source.entryId };
    const fail = async () => {
      enqueue(simplify(altered), simplify(altered), simplify(altered));
      const failed = await client.rephraseTutorEntry(projectId, { ...request, commandId: newCommandId() });
      await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('failed');
      expect((await chat()).entries.some((entry) => entry.author === 'tutor' && entry.seq > failed.seq)).toBe(false);
      return failed.refs.turnId!;
    };
    const start = requests.length;
    const retry = { ...base, failedTurnId: await fail(), commandId: newCommandId() };
    expect(requests).toHaveLength(start + 3);
    const context = tutorRequestContext(requests[start]!);
    expect(context).toEqual({ conceptId: 'a', source: question, request: '↻ più semplice', limits });

    const testId = newCommandId();
    await db.query(`INSERT INTO assessment_runs(id,project_id,kind,status,started_at,question_limit) VALUES ($1,$2,'pretest','running',now(),3)`, [testId, projectId]);
    await expect(client.retryTutor(projectId, retry)).rejects.toMatchObject({ status: 409, details: { conflictType: 'exercise_answer_required' } });
    expect(requests).toHaveLength(start + 3);
    await db.query("UPDATE assessment_runs SET status='concluded', conclusion_reason='stopped', concluded_at=now() WHERE id=$1", [testId]);

    enqueue(simplify(simplified));
    await client.retryTutor(projectId, retry);
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('idle');
    expect(tutorRequestContext(requests[start + 3]!)).toEqual(context);
    const resumed = await chat();
    expect(resumed.entries.filter((entry) => entry.author === 'tutor' && entry.rephraseOf === source.entryId)).toEqual([
      expect.objectContaining({ action: 'explain', text: simplified, rephraseSourceSeq: source.seq }),
    ]);
    for (const text of [altered, ...options]) expect(JSON.stringify(resumed.entries.filter((entry) => entry.rephraseOf))).not.toContain(text);

    const failedTurnId = await fail();
    const focus = (await client.getProject(projectId)).focus;
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: focus.activationVersion, nodeId: 'b', access: 'learner_request' });
    const moved = (await client.getProject(projectId)).focus;
    const current = { sessionId: moved.activeSessionId!, expectedActivationVersion: moved.activationVersion };
    const count = requests.length;
    await expect(client.retryTutor(projectId, { ...current, failedTurnId, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    await expect(client.rephraseTutorEntry(projectId, { ...request, ...current, commandId: newCommandId() })).rejects.toMatchObject({ status: 404 });
    expect(requests).toHaveLength(count);
  } finally { await db.end(); await close(); }
}, 120_000);

it.each([true, false])('una prova avviata durante la semplificazione in volo ne impedisce consegna e correzioni (risposta valida %s)', async (valid) => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  const hold = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, send } = await project('Semplificazione e prova concorrenti');
    const source = await send('Fammi una domanda.', ask);
    await admit(db, projectId, 'b1', 'recall');
    const request = () => client.rephraseTutorEntry(projectId, { sessionId, expectedActivationVersion: 1, entryId: source.entryId, choice: 'simplify', commandId: newCommandId() });
    enqueue({ ...simplify(valid ? simplified : altered), hold: hold.promise }, simplify(simplified));
    await request();
    await expect.poll(() => requests.length, { timeout: 20_000 }).toBe(2);
    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'b' });
    expect((await client.getProject(projectId)).testOut?.status).toBe('running');
    hold.resolve();
    const chat = async () => (await client.getProject(projectId)).conversation!;
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('failed');
    await expect(request()).rejects.toMatchObject({ status: 409, details: { conflictType: 'exercise_answer_required' } });
    const after = await chat();
    expect(after.entries.some((entry) => entry.author === 'tutor' && entry.rephraseOf === source.entryId)).toBe(false);
    for (const text of [simplified, altered]) expect(JSON.stringify(after)).not.toContain(text);
    expect(after.entries.find((entry) => entry.entryId === source.entryId)).toEqual(source);
    expect(requests).toHaveLength(2);
  } finally { hold.resolve(); await db.end(); await close(); }
}, 95_000);
