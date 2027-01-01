import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { EXERCISE_REQUEST_MESSAGE, type CompletedReceipt, type PracticeAnchor } from '../packages/contract/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { newCommandId, type MentatClient } from '../packages/sdk/src/index';
import type { ProviderAnswer } from './e2e/support/fixtb-study';
import { admit, teach } from './fixtures/adaptive';
import { studyEnvironment } from './fixtures/study';

type Pool = DatabaseConnection['pool'];

const explainOn = (conceptId: string, targetId: string, message: string): ProviderAnswer => ({ name: 'explain', args: {
  conceptId, intent: 'Spiegare', targetIds: [targetId], presentation: { message },
} });
const refusal = (conflictType: string) => ({ status: 409, details: { conflictType } });

function learner(client: MentatClient, db: Pool, projectId: string, sessionId: string) {
  const chat = async () => (await client.getProject(projectId)).conversation!;
  const anchor = async (): Promise<PracticeAnchor> => {
    const { focus, conversation } = await client.getProject(projectId);
    return { sessionId, turnId: conversation!.turnId!, expectedActivationVersion: focus.activationVersion, targetRevision: '1' };
  };
  return {
    chat, anchor,
    practice: (targetId: string, at: PracticeAnchor, commandId = newCommandId()) =>
      client.waitingPractice(projectId, { commandId, action: 'practice', targetId, ...at }),
    view: (turnId?: string) => client.getWaitingPractice(projectId, { sessionId, turnId }),
    preparations: async () => (await client.getProject(projectId)).exercisePreparations ?? [],
    rows: async () => (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM waiting_practices WHERE session_id=$1', [sessionId])).rows[0]!.n,
    move: async (nodeId: string) => {
      const { focus } = await client.getProject(projectId);
      await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: focus.activationVersion, nodeId });
    },
    setWaiting: async (waitingEnabled: boolean) => {
      const coach = await client.getStudyCoach(projectId);
      await client.setStudyCoach(projectId, { commandId: newCommandId(), change: { type: 'preferences', expectedVersion: coach.version,
        preferences: { ...coach.preferences, waitingEnabled } } });
    },
  };
}

it('allena un obiettivo trattato scelto, senza voto né riuso nella prova, e rifiuta ogni ancora non corrente', async () => {
  const { project, client, connect, environment, requests, close } = await studyEnvironment(undefined, { coverage: 'recorded' });
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Aree');
    await send('Partiamo dal quadrato.', teach('Conta i quadratini.'));
    const items = {
      a1: [await admit(db, projectId, 'a1', 'reserve'), await admit(db, projectId, 'a1', 'matching')],
      a2: [await admit(db, projectId, 'a2', 'reserve'), await admit(db, projectId, 'a2', 'binary'), await admit(db, projectId, 'a2')],
      b1: [await admit(db, projectId, 'b1', 'reserve'), await admit(db, projectId, 'b1', 'completion')],
    };
    const old = (await client.getProject(projectId)).conversation!.turnId!;
    await send('E il rettangolo?', teach('Base per altezza.'));
    const { chat, anchor, practice, view, preparations, rows, move, setWaiting } = learner(client, db, projectId, sessionId);
    const current = await anchor();

    await setWaiting(false);
    await expect(client.waitingPractice(projectId, { commandId: newCommandId(), action: 'open', sessionId, turnId: current.turnId }))
      .rejects.toMatchObject(refusal('waiting_practice_disabled'));
    const coach = await client.getStudyCoach(projectId);
    const turns = requests.length;
    const entries = (await chat()).entries.length;

    const otherSession = await practice('a2', { ...current, sessionId: randomUUID() }).catch((error: { status: number }) => error);
    expect([404, 409]).toContain(otherSession.status);
    for (const stale of [{ ...current, expectedActivationVersion: current.expectedActivationVersion + 1 }, { ...current, targetRevision: '2' }, { ...current, turnId: old }]) {
      await expect(practice('a2', stale)).rejects.toMatchObject({ status: 409 });
    }
    await expect(practice('a3', current)).rejects.toMatchObject(refusal('target_not_covered'));
    await expect(practice('b1', current)).rejects.toMatchObject({ status: 409 });
    expect(await rows()).toBe(0);

    const commands = [newCommandId(), newCommandId()];
    const raced = await Promise.allSettled(commands.map((commandId) => practice('a2', current, commandId)));
    const shown = await view(current.turnId);
    if (shown.state !== 'question') throw new Error('Allenamento mirato non aperto');
    expect(await rows()).toBe(1);
    for (const result of raced) {
      if (result.status === 'fulfilled') expect(result.value.refs.practiceId).toBe(shown.practiceId);
      else expect(result.reason).toMatchObject({ status: 409 });
    }
    const winner = raced.findIndex((result) => result.status === 'fulfilled');
    expect(winner).toBeGreaterThanOrEqual(0);
    const receipt = (raced[winner] as PromiseFulfilledResult<CompletedReceipt>).value;
    const replayed = commands[winner]!;
    expect(await practice('a2', current, replayed)).toEqual(receipt);
    for (const changed of [{ target: 'a1', at: current }, { target: 'a2', at: { ...current, expectedActivationVersion: current.expectedActivationVersion + 1 } }]) {
      await expect(practice(changed.target, changed.at, replayed)).rejects.toMatchObject({ status: 409, code: 'command_id_reused' });
    }
    await expect(practice('a1', current)).rejects.toMatchObject(refusal('waiting_practice_open'));
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a1', study: current })).rejects.toMatchObject(refusal('waiting_practice_open'));
    await expect(connect().administerExercise(projectId, { commandId: newCommandId(), targetId: 'a1' })).rejects.toMatchObject(refusal('waiting_practice_open'));
    await expect(connect().sendTutorMessage(projectId, { commandId: newCommandId(), sessionId,
      expectedActivationVersion: current.expectedActivationVersion, text: EXERCISE_REQUEST_MESSAGE })).rejects.toMatchObject(refusal('waiting_practice_open'));

    expect(shown).toMatchObject({ turnId: current.turnId, practiceTarget: { targetId: 'a2', statement: 'Alfa 2' } });
    expect(items.a2.slice(1)).toContain(shown.item.itemId);
    expect(JSON.stringify(shown)).not.toMatch(/correct|acceptedAnswers|referenceAnswer/);
    expect(await view()).toEqual(shown);
    expect(await connect().getWaitingPractice(projectId, { sessionId, turnId: current.turnId })).toEqual(shown);
    const reserved = await preparations();
    expect(reserved.find((preparation) => preparation.itemId === shown.item.itemId)).toMatchObject({ status: 'admitted', practiceOnly: true });
    expect(reserved.find((preparation) => preparation.itemId === items.a2[0])?.practiceOnly).toBeUndefined();
    await setWaiting(true);
    await setWaiting(false);
    expect(await view(current.turnId)).toEqual(shown);

    await client.waitingPractice(projectId, { commandId: newCommandId(), action: 'skip', sessionId, turnId: current.turnId, practiceId: shown.practiceId });
    expect(await practice('a2', current, replayed)).toEqual(receipt);
    expect(await rows()).toBe(1);
    await practice('a2', current);
    const next = await view(current.turnId);
    if (next.state !== 'question') throw new Error('Seconda domanda mirata assente');
    expect(next.practiceTarget).toEqual({ targetId: 'a2', statement: 'Alfa 2' });
    expect(items.a2.slice(1).filter((itemId) => itemId !== shown.item.itemId)).toEqual([next.item.itemId]);
    const answer = { commandId: newCommandId(), action: 'answer' as const, sessionId, turnId: current.turnId, practiceId: next.practiceId, answer: { kind: 'dont_know' as const } };
    const checked = await client.waitingPractice(projectId, answer);
    expect(await client.waitingPractice(projectId, answer)).toEqual(checked);
    await expect(client.waitingPractice(projectId, { ...answer, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    const corrected = await view(current.turnId);
    expect(corrected).toMatchObject({ state: 'checked', outcome: 'fail', practiceTarget: { targetId: 'a2' }, explanation: expect.stringMatching(/Vero|Nove/) });
    await admit(db, projectId, 'a2', 'binary'); // A new ID for a question already shown is not a new practice opportunity.
    await expect(practice('a2', current)).rejects.toMatchObject(refusal('waiting_practice_exhausted'));
    expect(await view(current.turnId)).toEqual(corrected);
    expect(await rows()).toBe(2);

    expect(requests).toHaveLength(turns);
    expect((await chat()).entries).toHaveLength(entries);
    expect((await chat()).turnId).toBe(current.turnId);
    for (const table of ['exercise_administrations', 'exercise_evidences', 'target_memory_states', 'memory_snapshots']) {
      expect((await db.query(`SELECT 1 FROM ${table} WHERE project_id=$1`, [projectId])).rowCount).toBe(0);
    }
    expect((await client.getStudyCoach(projectId)).active?.guidance.outcomes).toEqual(coach.active?.guidance.outcomes);
    await expect(practice('a3', current)).rejects.toMatchObject(refusal('target_not_covered'));

    await move('b');
    await send('Passiamo a Beta.', explainOn('b', 'b1', 'Beta parte da qui.'));
    const onB = await anchor();
    await expect(practice('a1', onB)).rejects.toMatchObject({ status: 409 });
    await practice('b1', onB);
    expect(await view(onB.turnId)).toMatchObject({ state: 'question', practiceTarget: { targetId: 'b1', statement: 'Beta 1' }, item: { itemId: items.b1[1] } });
    await move('a');
    const back = (await client.getProject(projectId)).focus.activationVersion;
    expect(await view()).not.toMatchObject({ practiceTarget: { targetId: 'b1' } });
    for (const [target, at] of [['b1', onB], ['a1', onB], ['a1', current]] as const) {
      await expect(practice(target, { ...at, expectedActivationVersion: back })).rejects.toMatchObject({ status: 409 });
    }
    await send('Torniamo al quadrato.', teach('Riprendiamo dal lato.'));
    const fresh = await anchor();
    await practice('a1', fresh);
    const unblocked = await view(fresh.turnId);
    if (unblocked.state !== 'question') throw new Error('La domanda lasciata su Beta blocca ancora');
    expect(unblocked).toMatchObject({ practiceTarget: { targetId: 'a1', statement: 'Alfa 1' }, item: { itemId: items.a1[1] } });
    await client.waitingPractice(projectId, { commandId: newCommandId(), action: 'skip', sessionId, turnId: fresh.turnId, practiceId: unblocked.practiceId });

    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a2', study: fresh, testOut: true })).rejects.toMatchObject({ status: 400 });
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a2', study: { ...current, expectedActivationVersion: back } }))
      .rejects.toMatchObject({ status: 409 });
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a3', study: fresh })).rejects.toMatchObject(refusal('target_not_covered'));
    const graded = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a2', study: fresh });
    if (graded.status !== 'completed') throw new Error('Doveva partire la prova di a2');
    expect((await client.getExercise(projectId, graded.refs.exerciseId!)).item?.itemId).toBe(items.a2[0]);
    await expect(practice('a1', fresh)).rejects.toMatchObject({ status: 409 });
  } finally { await db.end(); await close(); }
}, 150_000);

it('una prova prenotata per la chat ferma le richieste esplicite e l’allenamento, non i messaggi, finché la chat resta sul suo nodo', async () => {
  const { project, client, environment, close } = await studyEnvironment(undefined, { coverage: 'recorded' });
  const db = createDatabase(environment.databaseUrl).pool;
  const release = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, send, begin } = await project('Prenotazioni');
    await send('Partiamo dal quadrato.', teach('Conta i quadratini.'));
    await admit(db, projectId, 'a1', 'reserve');
    await admit(db, projectId, 'a1');
    const { chat, anchor, practice, view, preparations, rows, move } = learner(client, db, projectId, sessionId);
    await environment.stopWorkersGracefully();
    const booked = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a3', alreadyKnown: true });
    expect(booked.status).toBe('accepted');
    const preparation = async () => (await preparations()).find((entry) => entry.workId === booked.refs.workId);
    expect(await preparation()).toMatchObject({ status: 'pending', pendingSessionId: sessionId });
    const at = await anchor();
    const busy = refusal('exercise_preparation_in_progress');
    await expect(practice('a1', at)).rejects.toMatchObject(busy);
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a1', study: at })).rejects.toMatchObject(busy);
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a3', alreadyKnown: true, study: at })).rejects.toMatchObject(busy);
    await expect(client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: at.expectedActivationVersion, text: EXERCISE_REQUEST_MESSAGE }))
      .rejects.toMatchObject(busy);

    const sent = await begin('Che cos’è un lato?', { ...teach('Un segmento del contorno.'), hold: release.promise });
    await expect.poll(async () => (await chat()).status, { timeout: 15_000 }).toBe('responding');
    await expect(client.waitingPractice(projectId, { commandId: newCommandId(), action: 'open', sessionId, turnId: sent.refs.turnId! }))
      .rejects.toMatchObject(busy);
    release.resolve();
    await expect.poll(async () => (await chat()).status, { timeout: 30_000 }).toBe('idle');
    expect(await rows()).toBe(0);

    await move('b');
    expect(await preparation()).toMatchObject({ status: 'pending' });
    expect((await preparation())?.pendingSessionId).toBeUndefined();
    await send('Passiamo a Beta.', explainOn('b', 'b1', 'Beta parte da qui.'));
    await admit(db, projectId, 'b1', 'reserve');
    const practised = await admit(db, projectId, 'b1', 'binary');
    const onB = await anchor();
    await practice('b1', onB);
    expect(await view(onB.turnId)).toMatchObject({ state: 'question', practiceTarget: { targetId: 'b1', statement: 'Beta 1' }, item: { itemId: practised } });
  } finally { release.resolve(); await db.end(); await close(); }
}, 120_000);

it('una prenotazione del Tutor sul nodo lasciato non blocca più la chat', async () => {
  const { project, client, environment, close } = await studyEnvironment(undefined, { coverage: 'recorded' });
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Cambio nodo');
    await send('Partiamo dal quadrato.', teach('Conta i quadratini.'));
    await environment.stopWorkersGracefully();
    const { chat, move, anchor } = learner(client, db, projectId, sessionId);
    const at = await anchor();
    const booked = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a1' });
    expect(booked.status).toBe('accepted');
    await db.query(`UPDATE exercise_preparations SET administration_request = administration_request || jsonb_build_object('tutorTurnId', $2::text, 'conceptId', 'a')
      WHERE work_id = $1`, [booked.refs.workId, at.turnId]);
    expect((await chat()).exerciseInFlight).toBe(true);
    await move('b');
    expect((await chat()).exerciseInFlight).toBeUndefined();
  } finally { await db.end(); await close(); }
}, 120_000);
