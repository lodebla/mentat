import { expect, it } from 'vitest';
import { EXERCISE_REQUEST_MESSAGE, type PracticeAnchor } from '../packages/contract/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { newCommandId, type MentatClient } from '../packages/sdk/src/index';
import { admit, teach } from './fixtures/adaptive';
import { studyEnvironment } from './fixtures/study';

const busy = { status: 409, details: { conflictType: 'exercise_preparation_in_progress' } };

function chat(client: MentatClient, db: DatabaseConnection['pool'], projectId: string, sessionId: string) {
  return {
    anchor: async (): Promise<PracticeAnchor> => {
      const { focus, conversation } = await client.getProject(projectId);
      return { sessionId, turnId: conversation!.turnId!, expectedActivationVersion: focus.activationVersion, targetRevision: '1' };
    },
    preparation: async (workId: string) => ((await client.getProject(projectId)).exercisePreparations ?? []).find((entry) => entry.workId === workId),
    practice: (targetId: string, at: PracticeAnchor) => client.waitingPractice(projectId, { commandId: newCommandId(), action: 'practice', targetId, ...at }),
    administered: async () => (await db.query('SELECT 1 FROM exercise_administrations WHERE project_id=$1', [projectId])).rowCount,
    changeRoadmap: () => db.query("UPDATE project_roadmaps SET version = version + 1 WHERE project_id=$1 AND status='approved'", [projectId]),
  };
}

it('l’avvio storico riusa solo la prova prenotata per la chat e non ne apre un’altra sullo stesso obiettivo finché la roadmap non cambia', async () => {
  const { project, client, environment, close } = await studyEnvironment(undefined, { coverage: 'recorded' });
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Riuso');
    await send('Partiamo dal quadrato.', teach('Conta i quadratini.'));
    const { preparation, administered, changeRoadmap } = chat(client, db, projectId, sessionId);
    await environment.stopWorkersGracefully();
    const historical = () => client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a3', alreadyKnown: true });

    const booked = await historical();
    expect(booked.status).toBe('accepted');
    const workId = booked.refs.workId!;
    expect(await preparation(workId)).toMatchObject({ status: 'pending', pendingSessionId: sessionId });
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a2', testOut: true })).rejects.toMatchObject(busy);
    await expect(client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'a' })).rejects.toMatchObject(busy);
    await expect(client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' })).rejects.toMatchObject(busy);
    expect((await preparation(workId))?.pendingTestOut).toBeUndefined();
    const again = await historical();
    expect(again).toMatchObject({ status: 'accepted', refs: { workId } });

    const level = (await preparation(workId))!.level;
    await admit(db, projectId, 'a3', level === 1 ? 'choice' : level === 2 ? 'recall' : 'open');
    await expect(historical()).rejects.toMatchObject({ ...busy, details: { ...busy.details, factId: workId } });
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a1' })).rejects.toMatchObject(busy);
    expect(await administered()).toBe(0);

    await changeRoadmap();
    expect(await preparation(workId)).toMatchObject({ status: 'pending' });
    expect((await preparation(workId))?.pendingSessionId).toBeUndefined();
    expect(await historical()).toMatchObject({ status: 'completed' });
    expect(await administered()).toBe(1);
  } finally { await db.end(); await close(); }
}, 150_000);

it('una verifica singola prenotata ferma gli avvii della chat finché è dovuta, e non nasconde un allenamento aperto', async () => {
  const { project, client, environment, close } = await studyEnvironment(undefined, { coverage: 'recorded' });
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Verifica');
    await send('Partiamo dal quadrato.', teach('Conta i quadratini.'));
    await admit(db, projectId, 'a1', 'reserve');
    await admit(db, projectId, 'a1');
    const { anchor, preparation, practice, administered, changeRoadmap } = chat(client, db, projectId, sessionId);
    await environment.stopWorkersGracefully();

    const testOut = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a3', testOut: true });
    expect(testOut.status).toBe('accepted');
    const workId = testOut.refs.workId!;
    expect(await preparation(workId)).toMatchObject({ status: 'pending', pendingTestOut: true });
    expect((await preparation(workId))?.pendingSessionId).toBeUndefined();
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a2', testOut: true })).rejects.toMatchObject(busy);

    const at = await anchor();
    const refusal = { ...busy, details: { ...busy.details, factId: workId } };
    await expect(practice('a1', at)).rejects.toMatchObject(refusal);
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a1', study: at })).rejects.toMatchObject(refusal);
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a1' })).rejects.toMatchObject(refusal);
    await expect(client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: at.expectedActivationVersion, text: EXERCISE_REQUEST_MESSAGE }))
      .rejects.toMatchObject(refusal);
    expect((await db.query('SELECT 1 FROM waiting_practices WHERE session_id=$1', [sessionId])).rowCount).toBe(0);

    await changeRoadmap();
    expect(await preparation(workId)).toMatchObject({ status: 'pending' });
    expect((await preparation(workId))?.pendingTestOut).toBeUndefined();
    await practice('a1', at);
    expect(await client.getWaitingPractice(projectId, { sessionId, turnId: at.turnId })).toMatchObject({ state: 'question', practiceTarget: { targetId: 'a1' } });
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a2', testOut: true }))
      .rejects.toMatchObject({ status: 409, details: { conflictType: 'waiting_practice_open' } });
    expect(await administered()).toBe(0);
    const question = await client.getWaitingPractice(projectId, { sessionId, turnId: at.turnId });
    if (question.state !== 'question') throw new Error('Allenamento scomparso');
    await client.waitingPractice(projectId, { commandId: newCommandId(), action: 'skip', sessionId, turnId: at.turnId, practiceId: question.practiceId });
    const next = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a3', testOut: true });
    expect(next.status).toBe('accepted');
    expect(next.refs.workId).not.toBe(workId);
    expect(await preparation(next.refs.workId!)).toMatchObject({ status: 'pending', pendingTestOut: true });
  } finally { await db.end(); await close(); }
}, 150_000);

it.each(['test-out', 'pretest'] as const)('il %s non nasconde la domanda della chat e può partire dopo Salta', async (kind) => {
  const { project, client, environment, close } = await studyEnvironment(undefined, { coverage: 'recorded' });
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Area');
    await send('Partiamo dal quadrato.', teach('Conta i quadratini.'));
    await admit(db, projectId, 'a1', 'reserve');
    await admit(db, projectId, 'a1');
    await admit(db, projectId, 'a1', 'recall');
    const { anchor, practice } = chat(client, db, projectId, sessionId);
    const at = await anchor();
    await practice('a1', at);
    const question = await client.getWaitingPractice(projectId, { sessionId });
    if (question.state !== 'question') throw new Error('Allenamento non aperto');
    const start = () => kind === 'test-out'
      ? client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'a' })
      : client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' });
    await expect(start()).rejects.toMatchObject({ status: 409, details: { conflictType: 'waiting_practice_open', factId: question.practiceId } });
    expect(await client.getWaitingPractice(projectId, { sessionId })).toEqual(question);
    expect((await db.query('SELECT 1 FROM assessment_runs WHERE project_id=$1', [projectId])).rowCount).toBe(0);
    await client.waitingPractice(projectId, { commandId: newCommandId(), action: 'skip', sessionId, turnId: at.turnId, practiceId: question.practiceId });
    const run = await start();
    expect(run.refs.runId).toBeTruthy();
    await expect(practice('a1', at)).rejects.toMatchObject({ status: 409, details: { conflictType: 'exercise_answer_required' } });
  } finally { await db.end(); await close(); }
}, 150_000);

it.each([true, false])('una verifica di nodo in preparazione ferma la verifica singola (chat attiva: %s)', async (active) => {
  const { project, client, environment, close } = await studyEnvironment();
  try {
    const { projectId, sessionId } = await project('Verifiche concorrenti');
    if (!active) await client.endSession(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await environment.stopWorkersGracefully();
    const run = await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'b' });
    expect(run.status).toBe('accepted');
    expect(run.refs.workId).toBeTruthy();
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a1', testOut: true }))
      .rejects.toMatchObject({ status: 409, details: { conflictType: 'assessment_running', factId: run.refs.runId } });
  } finally { await close(); }
}, 120_000);

it('senza chat attiva la verifica singola prenotata impedisce altre verifiche', async () => {
  const { project, client, environment, close } = await studyEnvironment();
  try {
    const { projectId, sessionId } = await project('Verifiche senza chat');
    await client.endSession(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await environment.stopWorkersGracefully();
    const first = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a1', testOut: true });
    expect(first.status).toBe('accepted');
    await expect.soft(client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'b' })).rejects.toMatchObject(busy);
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a2', testOut: true })).rejects.toMatchObject(busy);
  } finally { await close(); }
}, 120_000);
