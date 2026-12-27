import { expect, it } from 'vitest';
import type { PracticeAnchor } from '../packages/contract/src/index';
import { createDatabase } from '../packages/db/src/index';
import { newCommandId } from '../packages/sdk/src/index';
import { admit, teach } from './fixtures/adaptive';
import { studyEnvironment } from './fixtures/study';

it.each(['pass', 'fail'] as const)('una domanda già valutata (%s) non passa all’allenamento e l’ultima nuova resta alla prova', async (outcome) => {
  const { project, client, enqueue, environment, close } = await studyEnvironment(undefined, { coverage: 'recorded' });
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Aree');
    await send('Partiamo dal quadrato.', teach('Conta i quadratini.'));
    const recall = await admit(db, projectId, 'a2', 'recall');
    async function evaluate(targetId: string, result: 'pass' | 'fail') {
      const itemId = await admit(db, projectId, targetId, 'reserve');
      const trial = await client.administerExercise(projectId, { commandId: newCommandId(), targetId });
      if (trial.status !== 'completed') throw new Error('Prova non somministrata');
      const exerciseId = trial.refs.exerciseId!;
      const comment = `Rivediamo il ragionamento su ${targetId}.`;
      enqueue(teach(comment));
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId,
        answer: { kind: 'answer', response: { type: 'true_false', selectedOptionId: result === 'pass' ? 'yes' : 'no' } } });
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.some((entry) => entry.text === comment), { timeout: 30_000 }).toBe(true);
      expect(await client.getExercise(projectId, exerciseId)).toMatchObject({ item: { itemId }, evidence: { outcome: result } });
    }

    await evaluate('a2', outcome);
    await evaluate('a1', 'fail');
    const fresh = await admit(db, projectId, 'a2');

    const { focus, conversation } = await client.getProject(projectId);
    const at: PracticeAnchor = { sessionId, turnId: conversation!.turnId!, expectedActivationVersion: focus.activationVersion, targetRevision: '1' };
    const practice = () => client.waitingPractice(projectId, { commandId: newCommandId(), action: 'practice', targetId: 'a2', ...at });
    await expect(practice()).rejects.toMatchObject({ status: 409, details: { conflictType: 'waiting_practice_exhausted' } });

    const spare = await admit(db, projectId, 'a2', 'binary');
    await practice();
    const shown = await client.getWaitingPractice(projectId, { sessionId, turnId: at.turnId });
    if (shown.state !== 'question') throw new Error('Allenamento mirato non aperto');
    expect(shown.item.itemId).toBe(spare);
    await client.waitingPractice(projectId, { commandId: newCommandId(), action: 'skip', sessionId, turnId: at.turnId, practiceId: shown.practiceId });
    await expect(practice()).rejects.toMatchObject({ status: 409, details: { conflictType: 'waiting_practice_exhausted' } });
    const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
    expect(preparations.find((preparation) => preparation.itemId === spare)?.practiceOnly).toBe(true);
    expect(preparations.find((preparation) => preparation.itemId === fresh)?.practiceOnly).toBeUndefined();

    const trial = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a2', study: at });
    if (trial.status !== 'completed') throw new Error('Doveva partire la prova di a2');
    const item = (await client.getExercise(projectId, trial.refs.exerciseId!)).item?.itemId;
    expect(item).toBe(outcome === 'pass' ? recall : fresh);
  } finally { await db.end(); await close(); }
}, 150_000);
