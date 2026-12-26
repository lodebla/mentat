import { randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { newCommandId } from '../packages/sdk/src/index';
import { studyEnvironment } from './fixtures/study';
import { admit, teach } from './fixtures/adaptive';

it('separa l’allenamento dalle prove reali, gestisce una risposta arrivata, due schede, salto e revoca', async () => {
  const { project, client, environment, requests, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  const release = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, send } = await project('Allenamento');
    await send('Partiamo dal quadrato.', teach('Calcola l’area contando i quadratini.'));
    const spare1 = await admit(db, projectId, 'a1', 'reserve');
    const spare2 = await admit(db, projectId, 'a2', 'reserve');
    await admit(db, projectId, 'a1');
    await admit(db, projectId, 'a2', 'binary');
    const read = (turnId?: string) => client.getWaitingPractice(projectId, { sessionId, turnId });
    const open = (turnId: string) => client.waitingPractice(projectId, { sessionId, turnId, commandId: newCommandId(), action: 'open' });
    expect(await read()).toEqual({ state: 'idle', available: false });
    await expect(open(randomUUID())).rejects.toMatchObject({ status: 409 });
    const before = await client.getStudyCoach(projectId);
    const turn = send('Mostrami un esempio.', { ...teach('Ecco l’esempio.'), hold: release.promise });
    await expect.poll(() => read()).toEqual({ state: 'idle', available: true });
    const turnId = (await client.getProject(projectId)).conversation!.turnId!;
    await expect(open(randomUUID())).rejects.toMatchObject({ status: 409 });
    await expect(client.getWaitingPractice(projectId, { sessionId: randomUUID(), turnId })).rejects.toMatchObject({ status: 404 });
    await Promise.all([open(turnId), open(turnId)]);
    const first = await read(turnId);
    if (first.state !== 'question') throw new Error('Allenamento non aperto');
    expect(first.item.type).toBe('multiple_choice');
    expect(JSON.stringify(first)).not.toMatch(/correct|acceptedAnswers|referenceAnswer/);
    expect((await db.query('SELECT count(*)::int AS n FROM waiting_practices WHERE session_id=$1', [sessionId])).rows[0].n).toBe(1);
    const skip = { sessionId, turnId, action: 'skip' as const, commandId: newCommandId(), practiceId: first.practiceId };
    expect(await client.waitingPractice(projectId, skip)).toEqual(await client.waitingPractice(projectId, skip));
    await open(turnId);
    const next = await read(turnId);
    if (next.state !== 'question') throw new Error('Seconda domanda assente');
    expect(next.item.itemId).not.toBe(first.item.itemId);
    await expect(client.waitingPractice(projectId, { ...skip, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    release.resolve(); await turn;
    expect(await read()).toEqual(next);
    const count = requests.length;
    const answer = { sessionId, turnId, action: 'answer' as const, practiceId: next.practiceId, commandId: newCommandId(),
      answer: { kind: 'answer' as const, response: { type: 'true_false', selectedOptionId: 'no' } } };
    const checked = await client.waitingPractice(projectId, answer);
    expect(await client.waitingPractice(projectId, answer)).toEqual(checked);
    await expect(client.waitingPractice(projectId, { ...answer, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    expect(await read(turnId)).toMatchObject({ state: 'checked', outcome: 'fail', explanation: expect.stringContaining('Vero'), available: false });
    await expect(open(turnId)).rejects.toMatchObject({ status: 409 });
    expect(requests.length).toBe(count);
    for (const table of ['exercise_administrations','exercise_evidences','target_memory_states','memory_snapshots']) {
      expect((await db.query(`SELECT 1 FROM ${table} WHERE project_id=$1`, [projectId])).rowCount).toBe(0);
    }
    expect((await client.getStudyCoach(projectId)).active?.guidance.outcomes).toEqual(before.active?.guidance.outcomes);
    await admit(db, projectId, 'a1', 'matching');
    await admit(db, projectId, 'a2', 'completion');
    const more = send('E se il lato raddoppia?', { ...teach('L’area quadruplica.'), hold: second.promise });
    await expect.poll(() => read()).toEqual({ state: 'idle', available: true });
    const later = (await client.getProject(projectId)).conversation!.turnId!;
    for (const response of [
      { type: 'matching', pairs: [{ leftId: 'area', rightId: 'product' }, { leftId: 'perimeter', rightId: 'sum' }, { leftId: 'side', rightId: 'root' }] },
      { type: 'completion', answers: [{ spaceId: 'lati', value: '4' }] },
    ]) {
      await open(later);
      const current = await read(later);
      if (current.state !== 'question') throw new Error('Nessuna nuova domanda');
      expect(current.item.type).toBe(response.type);
      await client.waitingPractice(projectId, { action: 'answer', commandId: newCommandId(), sessionId, turnId: later, practiceId: current.practiceId,
        answer: { kind: 'answer', response } });
      expect(await read(later)).toMatchObject({ state: 'checked', outcome: 'pass' });
    }
    await open(later);
    await client.setStudyCoach(projectId, { commandId: newCommandId(), change: { type: 'preferences', expectedVersion: before.version,
      preferences: { ...before.preferences, waitingEnabled: false } } });
    expect(await read()).toEqual({ state: 'idle', available: false });
    expect((await db.query('SELECT status FROM waiting_practices WHERE session_id=$1 ORDER BY ordinal',[sessionId])).rows.map((r) => r.status)).toEqual(['skipped','checked','checked','checked','discarded']);
    second.resolve(); await more;
    // Even a different item on the same target must not reveal a correction during a grade.
    const wait = Promise.withResolvers<void>();
    const enabled = await client.getStudyCoach(projectId);
    await client.setStudyCoach(projectId, { commandId: newCommandId(), change: { type: 'preferences', expectedVersion: enabled.version,
      preferences: { ...enabled.preferences, waitingEnabled: true } } });
    const sample = send('Ancora una prova.', { ...teach('La figura ha lati uguali.'), hold: wait.promise });
    await expect.poll(() => read()).toMatchObject({ state: 'idle', available: true });
    const issued = (await client.getProject(projectId)).conversation!.turnId!;
    await open(issued);
    const pending = await read(issued);
    wait.resolve(); await sample;
    if (pending.state !== 'question') throw new Error('Allenamento non aperto');
    const target = (await db.query('SELECT target_id FROM exercise_preparations WHERE project_id=$1 AND item_id=$2', [projectId,pending.item.itemId])).rows[0].target_id;
    const evaluation = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: target });
    if (evaluation.status !== 'completed') throw new Error('Doveva essere disponibile una prova valutata');
    const grade = await client.getExercise(projectId, evaluation.refs.exerciseId!);
    expect(grade.item?.itemId).toBe(target === 'a1' ? spare1 : spare2);
    expect(await read(issued)).toEqual({ state: 'idle', available: false });
    await expect(client.waitingPractice(projectId, { action: 'answer', commandId: newCommandId(), sessionId, turnId: issued,
      practiceId: pending.practiceId, answer: { kind: 'dont_know' } })).rejects.toMatchObject({ status: 409 });
    await client.waitingPractice(projectId, { action: 'skip', commandId: newCommandId(), sessionId, turnId: issued, practiceId: pending.practiceId });
    await db.query('DELETE FROM waiting_practices WHERE session_id=$1', [sessionId]);
    const duplicate = await admit(db, projectId, 'a2', 'binary');
    const remains = await db.query('SELECT work_id FROM assessment_pool WHERE project_id=$1 ORDER BY work_id', [projectId]);
    expect(remains.rows.map((row) => row.work_id)).not.toContain(next.item.itemId);
    expect(remains.rows.map((row) => row.work_id)).toContain(spare2);
    expect(remains.rows.map((row) => row.work_id)).not.toContain(duplicate);
  } finally { release.resolve(); second.resolve(); await db.end(); await close(); }
}, 120_000);
