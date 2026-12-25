import { expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { STUDY_STRATEGIES } from '../packages/engine/src/index';
import { newCommandId } from '../packages/sdk/src/index';
import { explainAnswer } from './e2e/support/fixtb-study';
import { admit, recordStudyOutcome, teach } from './fixtures/adaptive';
import { studyEnvironment } from './fixtures/study';

const ask = (question: string) => ({ name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, question, response: { kind: 'free_text' } } });
const exercise = { name: 'exercise', args: { conceptId: 'a', knowledgeTarget: 'a1', intent: 'Verificare', presentation: { message: 'Una prova.' } } };
const instruction = (body: string) => {
  const { messages } = JSON.parse(body) as { messages: { role: string; content: string }[] };
  return messages.find((message) => message.role === 'system')!.content;
};

it('separa la proposta dalla preferenza e avvia solo l’attività confermata, senza rispondere né valutare', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  const gate = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, send } = await project('Le leve');
    const first = await client.getStudyCoach(projectId);
    const preferences = { ...first.preferences, technique: 'retrieval' as const };
    await client.setStudyCoach(projectId, { commandId: newCommandId(), change: { type: 'preferences', expectedVersion: first.version, preferences } });
    const question = await send('Partiamo dal fulcro', ask('Cosa cambia quando allunghi il braccio?'));
    const coach = await client.getStudyCoach(projectId);
    expect(coach.active!.guidance).toMatchObject({ technique: 'retrieval', recommendation: { technique: 'prediction', reason: expect.any(String) } });
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const before = await chat();
    const activity = { afterTurnId: before.turnId!, conceptId: 'a', technique: 'example' as const };
    const command = { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, activity };
    const start = () => client.startTutor(projectId, command);
    await expect(client.startTutor(projectId, { ...command, activity: { ...activity, conceptId: 'b' } })).rejects.toMatchObject({ status: 409 });
    const firstRequest = requests.length;
    enqueue({ ...exercise, hold: gate.promise }, { name: 'next', args: { reason: 'objective_met' } }, explainAnswer('Due pesi uguali alla stessa distanza si bilanciano.'));
    const [one, replay] = await Promise.all([start(), start()]);
    expect(replay).toEqual(one);
    await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(firstRequest + 1);
    expect(instruction(requests[firstRequest]!)).toContain(STUDY_STRATEGIES.example.instruction);
    expect(instruction(requests[firstRequest]!)).not.toContain(STUDY_STRATEGIES.retrieval.instruction);
    await expect(client.startTutor(projectId, { ...command, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    await expect(client.startTutor(projectId, { ...command, activity: { ...activity, technique: 'diagram' } })).rejects.toMatchObject({ status: 409, code: 'command_id_reused' });
    gate.resolve();
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('idle');
    const after = await chat();
    expect(after.entries.slice(before.entries.length).map((entry) => [entry.author, entry.text])).toEqual([['tutor', 'Due pesi uguali alla stessa distanza si bilanciano.']]);
    expect(after.entries.find((entry) => entry.entryId === question.entryId)?.open).toBe(true);
    expect(after.nextStep).toBeUndefined();
    expect(after.exerciseInFlight).toBeFalsy();
    expect((await db.query('SELECT question_outcome FROM tutor_entries WHERE id=$1', [question.entryId])).rows).toEqual([{ question_outcome: null }]);
    expect((await db.query('SELECT technique, experiment_id FROM study_guidance WHERE entry_id=$1', [after.entries.at(-1)!.entryId])).rows).toEqual([{ technique: 'example', experiment_id: null }]);
    expect(await start()).toEqual(one);
    await expect(client.startTutor(projectId, { ...command, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    expect(await client.getStudyCoach(projectId)).toMatchObject({ preferences, version: coach.version, active: { version: coach.active!.version, checkIn: coach.active!.checkIn } });
    await send('Vorrei ricordare il principio', ask('Che ruolo ha il fulcro?'));
    expect(instruction(requests.at(-1)!)).toContain(STUDY_STRATEGIES.retrieval.instruction);
    expect(instruction(requests.at(-1)!)).not.toContain(STUDY_STRATEGIES.example.instruction);
    expect(requests.at(-1)).toContain('Due pesi uguali alla stessa distanza si bilanciano.');
    expect(requests.at(-1)).not.toContain('activityLabel');
    expect((await db.query('SELECT 1 FROM exercise_evidences WHERE project_id=$1', [projectId])).rowCount).toBe(0);
  } finally { gate.resolve(); await db.end(); await close(); }
}, 95_000);

it('conserva la tecnica dopo un guasto tecnico, non dopo Ferma o un cambio di sezione', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  const gate = Promise.withResolvers<void>();
  const failing = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, send, begin } = await project('Corrente');
    await send('Qual è il primo passo?', explainAnswer('Osserva il circuito.'));
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const base = { sessionId, expectedActivationVersion: 1 };
    const activity = { conceptId: 'a', afterTurnId: (await chat()).turnId!, technique: 'analogy' as const };
    const invalid = { name: 'next', args: { reason: 'objective_met' } };
    enqueue({ ...invalid, hold: failing.promise }, invalid, invalid);
    const failed = await client.startTutor(projectId, { ...base, commandId: newCommandId(), activity });
    await begin('Il generatore fa parte del circuito?');
    failing.resolve();
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('failed');
    expect((await chat()).turnId).toBe(failed.refs.turnId);
    expect((await db.query('SELECT 1 FROM study_guidance g JOIN tutor_entries e ON e.id=g.entry_id WHERE e.turn_id=$1', [failed.refs.turnId])).rowCount).toBe(0);
    const retryIndex = requests.length;
    enqueue(explainAnswer('Come l’acqua che scorre in un tubo.'), explainAnswer('Sì, fornisce energia.'));
    await expect(client.retryTutor(projectId, { ...base, commandId: newCommandId(), failedTurnId: activity.afterTurnId })).rejects.toMatchObject({ status: 409 });
    await expect(client.retryTutor(projectId, { ...base, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    const retry = { ...base, commandId: newCommandId(), failedTurnId: failed.refs.turnId! };
    const receipt = await client.retryTutor(projectId, retry);
    expect(await client.retryTutor(projectId, retry)).toEqual(receipt);
    await expect.poll(async () => (await chat()).entries.at(-1)?.text, { timeout: 20_000 }).toBe('Sì, fornisce energia.');
    expect((await chat()).entries.filter((entry) => entry.author === 'tutor').slice(-2).map((entry) => entry.activityLabel))
      .toEqual(['Analogia', undefined]);
    expect(instruction(requests[retryIndex]!)).toContain(STUDY_STRATEGIES.analogy.instruction);
    expect(instruction(requests.at(-1)!)).not.toContain(STUDY_STRATEGIES.analogy.instruction);
    const count = requests.length;
    enqueue({ ...explainAnswer('Non deve arrivare.'), hold: gate.promise });
    const stopped = await client.startTutor(projectId, { ...base, commandId: newCommandId(), activity: { ...activity, afterTurnId: (await chat()).turnId! } });
    await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(count + 1);
    await client.stopTutor(projectId, { ...base, commandId: newCommandId(), turnId: stopped.refs.turnId! });
    gate.resolve();
    await expect(client.retryTutor(projectId, { ...base, commandId: newCommandId(), failedTurnId: stopped.refs.turnId! })).rejects.toMatchObject({ status: 409 });
    await send('Ripartiamo dal circuito', explainAnswer('Ora osserva il generatore.'));
    expect(instruction(requests.at(-1)!)).not.toContain(STUDY_STRATEGIES.analogy.instruction);
    const latest = (await chat()).turnId!;
    for (const nodeId of ['b', 'a']) {
      const { focus } = await client.getProject(projectId);
      await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: focus.activationVersion, nodeId });
    }
    await expect(client.startTutor(projectId, { ...base, commandId: newCommandId(), activity: { ...activity, afterTurnId: latest } })).rejects.toMatchObject({ status: 409 });
    const { activationVersion } = (await client.getProject(projectId)).focus;
    await expect(client.startTutor(projectId, { sessionId, expectedActivationVersion: activationVersion, commandId: newCommandId(),
      activity: { ...activity, afterTurnId: latest } })).rejects.toMatchObject({ status: 409 });
    expect((await chat()).entries.some((entry) => entry.text === 'Non deve arrivare.')).toBe(false);
  } finally { gate.resolve(); failing.resolve(); await db.end(); await close(); }
}, 95_000);

it('riprende solo la tecnica fallita mostrata, anche se è stata cancellata un’altra chat', async () => {
  const { project, client, environment, enqueue, requests, close } = await studyEnvironment();
  try {
    const { projectId, sessionId, send } = await project('Le superfici');
    const current = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'a', newChat: true });
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const fail = async (technique: 'example' | 'analogy') => {
      const invalid = { name: 'next', args: { reason: 'objective_met' } };
      enqueue(invalid, invalid, invalid);
      const receipt = await client.startTutor(projectId, { sessionId: current.refs.sessionId!, commandId: newCommandId(), expectedActivationVersion: 2,
        activity: { conceptId: 'a', afterTurnId: (await chat()).turnId!, technique } });
      await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('failed');
      return receipt.refs.turnId!;
    };
    await send('Partiamo dal lato.', teach('Guarda il quadrato.'));
    const first = await fail('example');
    await send('Cambia esempio.', teach('Pensa alle piastrelle.'));
    const second = await fail('analogy');
    const retry = { sessionId: current.refs.sessionId!, commandId: newCommandId(), expectedActivationVersion: 2, failedTurnId: first };
    const count = requests.length;
    await expect(client.retryTutor(projectId, retry)).rejects.toMatchObject({ status: 409 });
    expect(requests).toHaveLength(count);
    await environment.runCli(['erase', '--session', sessionId]);
    const { focus } = await client.getProject(projectId);
    expect(focus.activationVersion).toBeGreaterThan(retry.expectedActivationVersion);
    enqueue(teach('Pensa a una scacchiera.'));
    await client.retryTutor(projectId, { ...retry, commandId: newCommandId(), failedTurnId: second, expectedActivationVersion: focus.activationVersion });
    await expect.poll(async () => (await chat()).entries.at(-1)?.activityLabel, { timeout: 20_000 }).toBe('Analogia');
    expect(instruction(requests[count]!)).toContain(STUDY_STRATEGIES.analogy.instruction);
  } finally { await close(); }
}, 95_000);

it('scegliere il braccio assegnato non diventa un secondo dato sperimentale e non aggira una prova', async () => {
  const { project, client, environment, requests, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  const gate = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, send, begin } = await project('Le superfici');
    const owner = (await db.query('SELECT account_id, created_at FROM projects WHERE id=$1', [projectId])).rows[0];
    for (let n = 20; n > 0; n--) await recordStudyOutcome(db, projectId, owner.account_id, 'a3', new Date(owner.created_at.getTime() - n * 86_400_000), 'recall');
    const initial = await client.getStudyCoach(projectId);
    await client.setStudyCoach(projectId, { commandId: newCommandId(), change: { type: 'preferences', expectedVersion: initial.version, preferences: { ...initial.preferences, experiment: true } } });
    expect((await client.getStudyCoach(projectId)).active?.guidance.techniqueSource).toBe('experiment');
    const first = await send('Come calcolo l’area?', teach('Osserva i lati del quadrato.'));
    const read = async (id: string) => (await db.query('SELECT technique, experiment_id FROM study_guidance WHERE entry_id=$1', [id])).rows[0];
    const assigned = await read(first.entryId);
    expect(assigned.experiment_id).toEqual(expect.any(String));
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const start = async () => client.startTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1,
      activity: { afterTurnId: (await chat()).turnId!, conceptId: 'a', technique: assigned.technique } });
    const sent = requests.length;
    enqueue({ ...ask('Come trovi l’area del quadrato?'), hold: gate.promise });
    await start();
    await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(sent + 1);
    const preferences = await client.getStudyCoach(projectId);
    await client.setStudyCoach(projectId, { commandId: newCommandId(), change: { type: 'preferences', expectedVersion: preferences.version,
      preferences: { ...preferences.preferences, experiment: false, technique: 'diagram' } } });
    gate.resolve();
    await expect.poll(async () => (await chat()).entries.at(-1)?.text, { timeout: 20_000 }).toBe('Come trovi l’area del quadrato?');
    expect(await read((await chat()).entries.at(-1)!.entryId)).toEqual({ technique: assigned.technique, experiment_id: null });
    expect(await read(first.entryId)).toEqual({ technique: assigned.technique, experiment_id: null });
    expect((await client.getStudyCoach(projectId)).preferences).toMatchObject({ technique: 'diagram', experiment: false });
    await admit(db, projectId, 'a1');
    await begin('Vorrei fare un esercizio.', exercise);
    await expect.poll(async () => (await client.getProject(projectId)).exercises?.some((item) => item.phase === 'awaiting_answer'), { timeout: 20_000 }).toBe(true);
    const count = requests.length;
    await expect(start()).rejects.toMatchObject({ status: 409 });
    expect(requests).toHaveLength(count);
  } finally { gate.resolve(); await db.end(); await close(); }
}, 95_000);
