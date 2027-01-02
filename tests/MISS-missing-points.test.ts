// After an answer «In parte» the next exercise is the same question, only for its missing points; an answered question never comes back as
// a new one; and a criterion the question never asks for is not lost. Real installation, scripted Reviewer.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { projectCandidates } from '../packages/db/src/review-plan';
import { newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, seedStudyPass, tutorTurnDone } from '../packages/testing/src/index';
import { admitOpen } from './fixtures/adaptive';
import { studyEnvironment } from './fixtures/study';

type Verdict = { id: string; met: boolean; quote: string | null; request?: string | null }[];
interface ReviewerInput { criteria: { id: string }[]; earlierAnswer?: string; learnerAnswer: string }

let study: Awaited<ReturnType<typeof studyEnvironment>>;
let db: DatabaseConnection['pool'];
let projectId = '';
let verdict: Verdict = [];
const reviewed: ReviewerInput[] = [];

const met = (id: string, quote: string) => ({ id, met: true, quote });
const unmet = (id: string, request: string | null) => ({ id, met: false, quote: null, request });
const criteria = (...ids: string[]) => ids.map((id) => ({ id, text: `Tratta ${id}` }));

beforeAll(async () => {
  study = await studyEnvironment((body) => {
    const user = (JSON.parse(body) as { messages: { role: string; content: string | { text: string }[] }[] }).messages.findLast(({ role }) => role === 'user')!;
    reviewed.push(JSON.parse(typeof user.content === 'string' ? user.content : user.content.map(({ text }) => text).join('')) as ReviewerInput);
    return { name: 'submit_verdict', args: { criteria: verdict, misconceptions: [], flags: [] } };
  });
  db = createDatabase(study.environment.databaseUrl).pool;
  ({ projectId } = await study.project('Risorse contese'));
  for (const targetId of ['a1', 'a2', 'a3']) await seedStudyPass(study.environment.databaseUrl, { projectId, targetId });
}, 120_000);

afterAll(async () => { await db?.end(); await study?.close(); });

const view = (exerciseId: string) => study.client.getExercise(projectId, exerciseId);

async function ask(targetId: string) {
  return view(await administeredExerciseId(study.client, projectId, { commandId: newCommandId(), targetId }, 20_000));
}

async function answer(exerciseId: string, text: string | null, ...scripted: Verdict) {
  verdict = scripted;
  await study.client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId,
    answer: text === null ? { kind: 'dont_know' } : { kind: 'answer', response: { type: 'open_short', text } } });
  if (text !== null) await study.client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'skip' });
  await expect.poll(async () => (await view(exerciseId)).phase, { timeout: 20_000 }).toBe('evaluated');
  await tutorTurnDone(study.client, projectId, 20_000);
  const evaluated = await view(exerciseId);
  if (evaluated.phase !== 'evaluated') throw new Error('Not evaluated');
  return evaluated.evidence;
}

it('chiede solo il punto mancante, lo somma a quelli già dati e mette in programma il ripasso intero dopo tre giorni', async () => {
  const question = await admitOpen(db, projectId, 'a1', 'Nomina la risorsa contesa e di’ per quanto resta occupata.', criteria('risorsa', 'durata', 'attesa'));
  const first = await ask('a1');
  expect(first).toMatchObject({ item: { itemId: question } });
  expect(first).not.toHaveProperty('completes');
  // «attesa» is private to the correction: the question never asks who waits, so nobody loses it.
  expect(await answer(first.exerciseId, 'La risorsa è la stampante.', met('risorsa', 'la stampante'), unmet('durata', 'di’ per quanto resta occupata'), unmet('attesa', null)))
    .toMatchObject({ outcome: 'partial', criteria: [{ id: 'risorsa', met: true }, { id: 'durata', met: false }] });
  await admitOpen(db, projectId, 'a1', 'Un’altra domanda sulla stampante.', criteria('risorsa', 'durata'));

  const completion = await ask('a1');
  expect(completion).toMatchObject({ item: { itemId: question }, selfAssessment: 'difficulty',
    completes: { exerciseId: first.exerciseId, keptCriterionIds: ['risorsa'], requests: ['di’ per quanto resta occupata'] } });
  expect(await answer(completion.exerciseId, 'Fino alla fine della stampa.', met('durata', 'Fino alla fine')))
    .toMatchObject({ outcome: 'pass', criteria: expect.arrayContaining([expect.objectContaining({ id: 'risorsa', met: true }), expect.objectContaining({ id: 'durata', met: true })]) });
  expect(reviewed.at(-1)).toMatchObject({ criteria: [{ id: 'durata' }], earlierAnswer: 'La risorsa è la stampante.', learnerAnswer: 'Fino alla fine della stampa.' });

  // The goal is passed now. The points came in two steps, the second with the solution in sight: one whole review is due three days later.
  const row = (await db.query<{ answered_at: Date; recall_outcome: string; elo_prediction: unknown }>(
    'SELECT e.answered_at, e.recall_outcome, a.elo_prediction FROM exercise_evidences e JOIN exercise_administrations a ON a.id=e.exercise_id WHERE a.id=$1', [completion.exerciseId])).rows[0]!;
  expect(row).toMatchObject({ recall_outcome: 'not_measured', elo_prediction: null });
  const dueAt = new Date(row.answered_at.getTime() + 3 * 86_400_000);
  const candidate = async (at: Date) => (await projectCandidates(db, projectId, at)).find(({ targetId }) => targetId === 'a1');
  expect(await candidate(new Date(dueAt.getTime() - 1))).toMatchObject({ needsVerification: false, dueAt: dueAt.toISOString() });
  expect(await candidate(dueAt)).toMatchObject({ dueAt: dueAt.toISOString(), level: 2, itemObtainable: true });
}, 90_000);

it('non ripropone una domanda già fatta: dopo «Non lo so» passa a una nuova, e senza una nuova non ne serve una vecchia', async () => {
  const question = await admitOpen(db, projectId, 'a2', 'Di’ chi usa la risorsa e quando la lascia.', criteria('uso', 'rilascio'));
  const first = await ask('a2');
  await answer(first.exerciseId, 'La usa il processo.', met('uso', 'il processo'), unmet('rilascio', 'quando la lascia'));
  const other = await admitOpen(db, projectId, 'a2', 'In un archivio condiviso, di’ chi scrive e chi legge.', criteria('scrive', 'legge'));
  const completion = await ask('a2');
  expect(completion).toMatchObject({ item: { itemId: question }, completes: { exerciseId: first.exerciseId } });
  await answer(completion.exerciseId, null);
  const next = await ask('a2');
  expect(next).toMatchObject({ item: { itemId: other } });
  expect(next).not.toHaveProperty('completes');
  // The Reviewer names no words of the question for the missing point: there is nothing precise to ask again.
  await answer(next.exerciseId, 'Scrive il redattore.', met('scrive', 'il redattore'), unmet('legge', 'parole assenti dalla domanda'));
  const shown = (await study.client.getProject(projectId)).exercises!.length;
  const receipt = await study.client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a2' }).catch(() => null);
  expect(receipt?.refs.exerciseId).toBeUndefined();
  expect((await study.client.getProject(projectId)).exercises).toHaveLength(shown);
}, 90_000);

it('completa in più passi, e un passo contestato riapre quello prima', async () => {
  const question = await admitOpen(db, projectId, 'a3', 'Indica causa, effetto, durata e rimedio del blocco.', criteria('causa', 'effetto', 'durata', 'rimedio'));
  const first = await ask('a3');
  await answer(first.exerciseId, 'Causa: due richieste. Effetto: attesa.', met('causa', 'due richieste'), met('effetto', 'attesa'), unmet('durata', 'durata'), unmet('rimedio', 'rimedio'));
  const second = await ask('a3');
  expect(second).toMatchObject({ completes: { keptCriterionIds: ['causa', 'effetto'], requests: ['durata', 'rimedio'] } });
  expect(await answer(second.exerciseId, 'Dura un minuto.', met('durata', 'un minuto'), unmet('rimedio', 'rimedio'))).toMatchObject({ outcome: 'partial' });
  const third = await ask('a3');
  expect(third).toMatchObject({ item: { itemId: question }, completes: { exerciseId: second.exerciseId, keptCriterionIds: expect.arrayContaining(['causa', 'effetto', 'durata']), requests: ['rimedio'] } });
  expect(await answer(third.exerciseId, 'Un timeout.', unmet('rimedio', 'rimedio'))).toMatchObject({ outcome: 'partial' });
  expect(reviewed.at(-1)!.earlierAnswer).toBe('Causa: due richieste. Effetto: attesa.\n\nDura un minuto.');
  await study.client.contestEvaluation(projectId, { commandId: newCommandId(), exerciseId: third.exerciseId, reason: 'Il timeout è un rimedio' });
  const again = await ask('a3');
  expect(again).toMatchObject({ completes: { exerciseId: second.exerciseId, requests: ['rimedio'] } });
  expect(await answer(again.exerciseId, 'Rilascio anticipato.', met('rimedio', 'Rilascio anticipato'))).toMatchObject({ outcome: 'pass' });
}, 120_000);
