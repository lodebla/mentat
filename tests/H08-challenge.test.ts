import { expect, it } from 'vitest';
import type { ChallengeExample } from '../packages/contract/src/index';
import { createDatabase, readConversation, readHistory, readSummarySources, searchHistory } from '../packages/db/src/index';
import { readLimits } from '../packages/instance/src/limits';
import { newCommandId } from '../packages/sdk/src/index';
import { tutorRequestContext } from '../packages/testing/src/tutor-requests';
import { admit, teach } from './fixtures/adaptive';
import { challengeAnswer, challengeSource } from './fixtures/challenge';
import { contrastAnswer } from './fixtures/contrast';
import { studyEnvironment } from './fixtures/study';

const ask = { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', targetIds: ['a1'], presentation: { message: challengeSource }, question: challengeSource, response: { kind: 'free_text' } } };
const { situation, facts, decision, ...privates } = challengeAnswer.args.example;
const shown = { situation, facts, decision };
const hidden = Object.values(privates);
const offer = (example: ChallengeExample, prerequisites = challengeAnswer.args.prerequisites) => ({ ...challengeAnswer, args: { ...challengeAnswer.args, prerequisites, example } });
const renumbered = offer({
  ...challengeAnswer.args.example,
  facts: 'Oggi tre persone hanno atteso in media 6 minuti. Non conosci le singole attese.',
  decision: 'Puoi annunciare che oggi tutti hanno ricevuto aiuto entro 7 minuti?',
  solution: 'No. Attese di 2, 6 e 10 minuti danno la stessa media di 6, ma una supera 7.',
  limit: 'Se il registro indicasse 7 minuti come attesa massima, potresti confermare l’annuncio.',
});
const transferred = offer({
  situation: 'Collaudo di due cartelle di disegni da stampare',
  facts: 'Ogni file deve pesare al massimo 20 MB. Nella cartella A la media è 15 MB. Nella cartella B il file più grande pesa 18 MB.',
  decision: 'Quale cartella puoi approvare senza aprire altri file?',
  solution: 'B. Ogni file rientra nel limite. In A due file da 5 e 25 MB sarebbero compatibili con la media, ma il secondo sarebbe troppo grande.',
  connection: 'Per controllare un vincolo su ciascun file serve il massimo. La media può nascondere un eccesso.',
  limit: 'Se il limite scendesse a 17 MB, non potresti approvare nessuna delle due senza altre verifiche o modifiche.',
});
const foreign = offer(challengeAnswer.args.example, ['la mediana divide a metà i dati ordinati']);

it('apre una sfida senza soluzioni, la svela una volta e rifiuta lo stesso caso con altri numeri', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Medie e valori estremi');
    const source = await send('Messaggio da non riportare', ask);
    const base = { sessionId, expectedActivationVersion: 1 };
    const command = { ...base, commandId: newCommandId(), choice: 'challenge' as const, entryId: source.entryId, topic: 'garanzie sui tempi di attesa' };
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const start = requests.length;
    enqueue(challengeAnswer);
    const open = () => client.rephraseTutorEntry(projectId, command);
    const [receipt, duplicate] = await Promise.all([open(), open()]);
    expect(duplicate).toEqual(receipt);
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('idle');
    const before = await chat();
    expect(requests).toHaveLength(start + 1);
    expect(tutorRequestContext(requests[start]!)).toEqual({ conceptId: 'a', source: challengeSource, request: '↻ applica il principio a un caso nuovo: garanzie sui tempi di attesa' });
    expect(requests[start]).not.toContain('Messaggio da non riportare');
    expect(before.entries.filter((entry) => entry.choice === 'challenge')).toHaveLength(1);
    const answer = before.entries.at(-1)!;
    const entryId = answer.entryId;
    expect(answer).toMatchObject({ action: 'explain', text: situation, rephraseOf: source.entryId, rephraseRequestSeq: receipt.seq });
    expect(answer.example).toEqual({ phase: 'challenge', ...shown });
    expect(JSON.stringify(answer)).not.toContain('prerequisites');
    const page = async () => (await client.getConversationPage(projectId, { sessionId, before: answer.seq + 1, limit: 1 })).entries[0]?.example;
    const events = async () => JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100));
    expect(await page()).toEqual(answer.example);
    for (const published of [JSON.stringify(before), await events()]) for (const text of hidden) expect(published).not.toContain(text);

    await expect(client.rephraseTutorEntry(projectId, { ...command, commandId: newCommandId(), guided: true })).rejects.toMatchObject({ status: 400 });
    for (const choice of ['challenge', 'contrast', 'shorter'] as const) {
      await expect(client.rephraseTutorEntry(projectId, { ...base, commandId: newCommandId(), choice, entryId })).rejects.toMatchObject({ status: 404 });
    }
    await expect(client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), replyToEntryId: entryId, text: 'No, perché manca il massimo.' }))
      .rejects.toMatchObject({ status: 409, details: { conflictType: 'question_not_open' } });
    for (const invalid of [shown, { ...shown, ...privates, limit: undefined }, { ...shown, ...privates, solution: null },
      { ...shown, ...privates, rule: 'Conta il massimo.' }, contrastAnswer.args.example]) {
      await expect(db.query('UPDATE tutor_entries SET worked_example=$1 WHERE id=$2', [invalid, entryId])).rejects.toMatchObject({ code: '23514' });
    }
    for (const phase of ['compared', 'review']) {
      await expect(db.query('UPDATE tutor_entries SET example_phase=$2 WHERE id=$1', [entryId, phase])).rejects.toMatchObject({ code: '23514' });
    }

    const reveal = { ...base, commandId: newCommandId(), entryId, part: 'challenge' as const };
    for (const part of ['contrast', 'completion', 'independent'] as const) {
      await expect(client.revealExample(projectId, { ...reveal, part })).rejects.toMatchObject({ status: 409, details: { conflictType: 'activity_changed' } });
    }
    await expect(client.revealExample(projectId, { ...reveal, expectedActivationVersion: 2 })).rejects.toMatchObject({ status: 409 });
    await expect(client.revealExample(projectId, { ...reveal, entryId: source.entryId })).rejects.toMatchObject({ status: 404 });
    expect(await page()).toEqual(answer.example);
    const unopened = await events();
    for (const text of hidden) expect(unopened).not.toContain(text);
    const show = () => client.revealExample(projectId, reveal);
    const [first, retried] = await Promise.all([show(), show()]);
    expect(retried).toEqual(first);
    await expect(client.revealExample(projectId, { ...reveal, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    const resolved = { phase: 'resolved', ...challengeAnswer.args.example };
    expect(await page()).toEqual(resolved);
    await expect(show()).resolves.toEqual(first);
    const after = await chat();
    expect(after.entries).toHaveLength(before.entries.length);
    expect(after.entries.find((entry) => entry.entryId === source.entryId)?.open).toBe(true);

    const again = requests.length;
    enqueue(renumbered, transferred);
    await client.rephraseTutorEntry(projectId, { ...base, commandId: newCommandId(), choice: 'challenge', entryId: source.entryId });
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('idle');
    expect(requests).toHaveLength(again + 2);
    expect(tutorRequestContext(requests[again]!)).toEqual({ conceptId: 'a', source: challengeSource, request: '↻ applica il principio a un caso nuovo' });
    for (const text of [situation, facts, decision, ...hidden]) expect(requests[again]).not.toContain(text);
    for (const text of [privates.solution, privates.limit]) expect(requests[again + 1]).not.toContain(text);
    const second = await chat();
    expect(second.entries.filter((entry) => entry.choice === 'challenge')).toHaveLength(2);
    const { solution, connection, limit, ...fresh } = transferred.args.example;
    expect(second.entries.at(-1)?.example).toEqual({ phase: 'challenge', ...fresh });
    for (const text of [renumbered.args.example.facts, renumbered.args.example.decision, solution, connection, limit]) expect(JSON.stringify(second)).not.toContain(text);
    expect(await page()).toEqual(resolved);

    const reply = requests.length;
    const message = 'La media da sola non basta per una promessa a ciascuno.';
    const reused = teach(message);
    enqueue({ ...reused, args: { ...reused.args, example: challengeAnswer.args.example } }, reused);
    await client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), replyToEntryId: source.entryId, text: 'Serve il valore più alto.' });
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('idle');
    expect(requests).toHaveLength(reply + 2);
    expect(tutorRequestContext(requests[reply]!)).toMatchObject({ domandaAperta: { seq: source.seq, domanda: challengeSource } });
    for (const text of [...Object.values(challengeAnswer.args.example), ...Object.values(transferred.args.example), command.topic, 'applica il principio']) {
      expect(requests[reply]).not.toContain(text);
    }
    const last = await chat();
    expect(last.entries.at(-2)?.replyToEntryId).toBe(source.entryId);
    expect(last.entries.at(-1)).toMatchObject({ text: message });
    expect(last.entries.at(-1)?.example).toBeUndefined();
    expect(last.entries.filter((entry) => entry.example)).toHaveLength(2);

    expect((await client.getPersonalDashboard({ projectId })).experience.feedback.rephrase).toBe(0);
    expect((await db.query("SELECT covered_target_ids, question, question_outcome FROM tutor_entries WHERE session_id=$1 AND worked_example IS NOT NULL", [sessionId])).rows)
      .toEqual([{ covered_target_ids: [], question: null, question_outcome: null }, { covered_target_ids: [], question: null, question_outcome: null }]);
    expect((await db.query('SELECT 1 FROM exercise_evidences WHERE project_id=$1', [projectId])).rowCount).toBe(0);
    const accountId = (await db.query('SELECT account_id FROM projects WHERE id=$1', [projectId])).rows[0].account_id;
    const caller = { projectId, accountId, limits: readLimits().history };
    const isolated = new Set(last.entries.filter((entry) => entry.choice === 'challenge' || entry.example).map((entry) => entry.entryId));
    const expected = last.entries.map((entry) => entry.entryId).filter((id) => !isolated.has(id));
    expect((await readSummarySources(db, { projectId, sessionId, afterSeq: 0 })).map((entry) => entry.entryId)).toEqual(expected);
    const history = await readHistory(db, caller, { sessionId });
    if ('error' in history) throw new Error(history.error);
    expect(history.items.map((entry) => entry.entryId)).toEqual(expected);
    expect(await searchHistory(db, caller, { query: 'Collaudo' })).toEqual({ results: [] });
    const context = JSON.stringify(await readConversation(db, projectId, sessionId, 'all'));
    for (const text of [situation, fresh.situation, ...hidden, solution]) expect(context).not.toContain(text);
  } finally { await db.end(); await close(); }
}, 120_000);

it('rifiuta un prerequisito estraneo, sospende la sfida durante una prova e la chiude con il cambio di nodo', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Garanzie e medie');
    const source = await send('Fammi una domanda.', ask);
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const base = { sessionId, expectedActivationVersion: 1 };
    const request = { ...base, commandId: newCommandId(), choice: 'challenge' as const, entryId: source.entryId };
    enqueue(foreign, foreign, foreign);
    const failed = await client.rephraseTutorEntry(projectId, request);
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('failed');
    const refused = await chat();
    expect(refused.entries.some((entry) => entry.example)).toBe(false);
    for (const text of [situation, ...hidden]) expect(JSON.stringify(refused)).not.toContain(text);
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
    enqueue(challengeAnswer);
    await client.retryTutor(projectId, retry);
    await expect.poll(async () => (await chat()).entries.at(-1)?.example?.phase, { timeout: 20_000 }).toBe('challenge');
    const opened = await chat();
    expect(opened.entries.filter((entry) => entry.choice === 'challenge')).toHaveLength(1);
    const reveal = { ...base, commandId: newCommandId(), entryId: opened.entries.at(-1)!.entryId, part: 'challenge' as const };
    await blocked(() => client.revealExample(projectId, reveal));
    expect((await chat()).entries.at(-1)?.example).toEqual({ phase: 'challenge', ...shown });

    const focus = (await client.getProject(projectId)).focus;
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: focus.activationVersion, nodeId: 'b', access: 'learner_request' });
    const moved = (await client.getProject(projectId)).focus;
    const current = { sessionId: moved.activeSessionId!, expectedActivationVersion: moved.activationVersion };
    await expect(client.revealExample(projectId, { ...reveal, ...current, commandId: newCommandId() })).rejects.toMatchObject({ status: 404 });
    await expect(client.rephraseTutorEntry(projectId, { ...request, ...current, commandId: newCommandId() })).rejects.toMatchObject({ status: 404 });
    for (const text of hidden) expect(JSON.stringify(await client.getProject(projectId))).not.toContain(text);
  } finally { await db.end(); await close(); }
}, 120_000);

it.each([true, false])('una prova avviata durante la sfida in volo ne impedisce consegna e correzioni (risposta valida %s)', async (valid) => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  const hold = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, send } = await project('Sfida e prova concorrenti');
    const source = await send('Fammi una domanda.', ask);
    await admit(db, projectId, 'b1', 'recall');
    const request = () => client.rephraseTutorEntry(projectId, { sessionId, expectedActivationVersion: 1, entryId: source.entryId, choice: 'challenge', commandId: newCommandId() });
    enqueue({ ...(valid ? challengeAnswer : foreign), hold: hold.promise });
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
    expect(after.entries.filter((entry) => entry.choice === 'challenge')).toHaveLength(1);
    expect(after.entries.some((entry) => entry.example)).toBe(false);
    for (const text of [situation, ...hidden]) expect(JSON.stringify(after)).not.toContain(text);
    expect(after.entries.find((entry) => entry.entryId === source.entryId)).toEqual(source);
    expect(after.entries.some((entry) => entry.replyToEntryId === source.entryId)).toBe(false);
    expect(requests).toHaveLength(2);
  } finally { hold.resolve(); await db.end(); await close(); }
}, 95_000);

it.each(['challenge', 'resolved'])('non ripropone in una nuova chat la sfida in fase %s, senza consultare gli altri progetti', async (phase) => {
  const { project, client, requests, enqueue, close } = await studyEnvironment();
  try {
    const first = await project('Limiti sui tempi');
    async function challenge(study: typeof first, repeated: boolean) {
      const { projectId } = study;
      const source = await study.send('Controlliamo una consegna.', ask);
      const focus = (await client.getProject(projectId)).focus;
      const active = { sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion };
      const start = requests.length;
      enqueue(challengeAnswer);
      if (repeated) enqueue(transferred);
      await client.rephraseTutorEntry(projectId, { ...active, commandId: newCommandId(), choice: 'challenge', entryId: source.entryId });
      const chat = async () => (await client.getProject(projectId)).conversation!;
      await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('idle');
      expect(requests).toHaveLength(start + (repeated ? 2 : 1));
      for (const text of [situation, decision, ...hidden]) expect(requests[start]).not.toContain(text);
      const entry = (await chat()).entries.at(-1)!;
      expect(entry.example).toMatchObject({ phase: 'challenge', situation: repeated ? transferred.args.example.situation : situation });
      return { ...active, entryId: entry.entryId };
    }
    const target = await challenge(first, false);
    if (phase === 'resolved') await client.revealExample(first.projectId, { ...target, part: 'challenge', commandId: newCommandId() });
    expect((await client.getProject(first.projectId)).conversation!.entries.at(-1)?.example?.phase).toBe(phase);
    const next = await client.activateSession(first.projectId, {
      commandId: newCommandId(), nodeId: 'a', newChat: true, expectedActivationVersion: target.expectedActivationVersion,
    });
    expect(next.refs.sessionId).not.toBe(first.sessionId);
    expect((await challenge(first, true)).sessionId).toBe(next.refs.sessionId);
    await challenge(await project('Un progetto separato'), false);
  } finally { await close(); }
}, 120_000);

it('una verifica singola blocca la soluzione solo finché vale la roadmap della prenotazione', async () => {
  const { project, client, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Verifiche e aiuti');
    const source = await send('Fammi una domanda.', ask);
    const base = { sessionId, expectedActivationVersion: 1 };
    enqueue(challengeAnswer);
    await client.rephraseTutorEntry(projectId, { ...base, commandId: newCommandId(), choice: 'challenge', entryId: source.entryId });
    const last = async () => (await client.getProject(projectId)).conversation!.entries.at(-1)!;
    await expect.poll(async () => (await last()).example?.phase, { timeout: 20_000 }).toBe('challenge');
    const entryId = (await last()).entryId;
    const reveal = () => client.revealExample(projectId, { ...base, entryId, part: 'challenge', commandId: newCommandId() });
    await environment.stopWorkersGracefully();
    const booked = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a3', testOut: true });
    expect(booked.status).toBe('accepted');
    await expect(reveal()).rejects.toMatchObject({ status: 409, details: { conflictType: 'exercise_answer_required' } });
    await db.query("UPDATE project_roadmaps SET version = version + 1 WHERE project_id=$1 AND status='approved'", [projectId]);
    await reveal();
    expect((await last()).example).toMatchObject({ phase: 'resolved', solution: privates.solution });
  } finally { await db.end(); await close(); }
}, 120_000);
