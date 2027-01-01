import { expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { newCommandId } from '../packages/sdk/src/index';
import { admit, teach } from './fixtures/adaptive';
import { studyEnvironment } from './fixtures/study';

it('riserva anche l’unica copia valutabile di un obiettivo mai trattato, senza offrirne le altre domande', async () => {
  const { project, client, environment, close } = await studyEnvironment(undefined, { coverage: 'recorded' });
  const db = createDatabase(environment.databaseUrl).pool;
  const release = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, send, begin } = await project('Riserve durante l’attesa');
    await send('Partiamo dal quadrato.', teach('Conta i quadratini.'));
    await admit(db, projectId, 'a1', 'reserve');
    await admit(db, projectId, 'a1', 'binary');
    const other = await admit(db, projectId, 'a3', 'binary');
    const turn = await begin('E il rombo?', { ...teach('Osserva i lati.'), hold: release.promise });
    const at = { sessionId, turnId: turn.refs.turnId! };
    const open = () => client.waitingPractice(projectId, { ...at, action: 'open', commandId: newCommandId() });
    expect(await client.getWaitingPractice(projectId, at)).toEqual({ state: 'idle', available: false });
    await expect(open()).rejects.toMatchObject({ status: 409, details: { conflictType: 'waiting_practice_exhausted' } });
    await admit(db, projectId, 'a3', 'matching');
    expect(await client.getWaitingPractice(projectId, at)).toEqual({ state: 'idle', available: false });
    const fresh = await admit(db, projectId, 'a1');
    await open();
    expect(await client.getWaitingPractice(projectId, at)).toMatchObject({ state: 'question', item: { itemId: fresh } });
    expect((await db.query('SELECT 1 FROM assessment_pool WHERE work_id=$1', [other])).rowCount).toBe(1);
  } finally { release.resolve(); await db.end(); await close(); }
}, 120_000);

it.each(['skip', 'answer'] as const)('non ripete lo stesso materiale con un nuovo ID dopo %s', async (action) => {
  const { project, client, environment, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  const release = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, send, begin } = await project('Copie della stessa domanda');
    await send('Partiamo dal quadrato.', teach('Conta i quadratini.'));
    await admit(db, projectId, 'a1', 'reserve');
    const first = await admit(db, projectId, 'a1');
    const turn = await begin('E con lato cinque?', { ...teach('Il risultato è venticinque.'), hold: release.promise });
    const at = { sessionId, turnId: turn.refs.turnId! };
    const open = () => client.waitingPractice(projectId, { ...at, commandId: newCommandId(), action: 'open' });
    const read = () => client.getWaitingPractice(projectId, at);
    await open();
    const question = await read();
    if (question.state !== 'question') throw new Error('Allenamento non aperto');
    const command = { ...at, commandId: newCommandId(), practiceId: question.practiceId };
    await client.waitingPractice(projectId, action === 'skip' ? { ...command, action } : { ...command, action,
      answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['two'] } } });
    const copy = await admit(db, projectId, 'a1');
    const grade = await db.query('SELECT work_id FROM assessment_pool WHERE work_id = ANY($1::uuid[])', [[first, copy]]);
    expect(grade.rowCount).toBe(action === 'skip' ? 2 : 0);
    expect.soft(await read()).toMatchObject(action === 'skip' ? { state: 'idle', available: false }
      : { state: 'checked', explanation: expect.stringContaining('Nove'), available: false });
    if (action === 'answer') {
      await db.query(`INSERT INTO exercise_item_retirements (project_id,item_id,work_id,reason,note,target_id,target_revision,level,retired_at)
        SELECT project_id,item_id,work_id,'manual','Soluzione ambigua',target_id,target_revision,level,now()
        FROM exercise_preparations WHERE work_id=$1`, [first]);
      expect(await read()).toEqual({ state: 'idle', available: false });
    }
    await expect(open()).rejects.toMatchObject({ status: 409, details: { conflictType: 'waiting_practice_exhausted' } });
    const different = await admit(db, projectId, 'a1', 'binary');
    await open();
    expect(await read()).toMatchObject({ state: 'question', item: { itemId: different } });
  } finally { release.resolve(); await db.end(); await close(); }
}, 120_000);
