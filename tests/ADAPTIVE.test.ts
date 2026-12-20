import { randomUUID } from 'node:crypto';
import { createDatabase } from '../packages/db/src/index';
import { expect, it } from 'vitest';
import { HINT_REQUEST_MESSAGE } from '../packages/contract/src/index';
import { newCommandId } from '../packages/sdk/src/index';
import { studyEnvironment } from './fixtures/study';
import { explainAnswer } from './e2e/support/fixtb-study';

it('separa le preferenze dei progetti, le rende revocabili e rifiuta una scheda con dati superati', async () => {
  const { project, client, close } = await studyEnvironment();
  try {
    const { projectId, sessionId } = await project('Aree e perimetri');
    const first = await client.getStudyCoach(projectId);
    expect(first.active?.guidance).toMatchObject({ calibration: { count: 0, observed: null }, transfer: { count: 0, rate: null } });
    expect(first.experiment.status).toBe('off');
    const preferences = { ...first.preferences, minutes: 5 as const, experiment: true, waitingEnabled: false };
    const update = { commandId: newCommandId(), change: { type: 'preferences' as const, expectedVersion: first.version, preferences } };
    const initial = await Promise.all([client.setStudyCoach(projectId, update), client.setStudyCoach(projectId, update)]);
    expect(initial[0]).toEqual(initial[1]);
    const changed = await client.getStudyCoach(projectId);
    expect(changed).toMatchObject({ preferences, version: 1, experiment: { status: 'collecting', sample: 0 } });
    await expect(client.setStudyCoach(projectId, { ...update, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    const { checkIn, version, conceptId, activationVersion } = first.active!;
    const check = { type: 'check_in' as const, expectedVersion: version, sessionId, conceptId, activationVersion,
      checkIn: { ...checkIn, reflection: 'stuck' as const, predictedDifficulty: 3 as const } };
    await expect(client.setStudyCoach(projectId, { commandId: newCommandId(), change: { ...check, checkIn: { ...check.checkIn, confusedWith: 'mancante' } } })).rejects.toMatchObject({ status: 400 });
    await expect(client.setStudyCoach(projectId, { commandId: newCommandId(), change: { ...check, activationVersion: activationVersion + 1 } })).rejects.toMatchObject({ status: 409 });
    await client.setStudyCoach(projectId, { commandId: newCommandId(), change: check });
    expect((await client.getStudyCoach(projectId)).active?.checkIn).toEqual(check.checkIn);
    await client.setStudyCoach(projectId, { commandId: newCommandId(), change: { ...update.change, expectedVersion: 1, preferences: first.preferences } });
    expect((await client.getStudyCoach(projectId)).experiment.status).toBe('off');
    const other = await project('Coordinate');
    expect((await client.getStudyCoach(other.projectId)).active?.checkIn).toEqual(checkIn);
    await expect(client.getStudyCoach(randomUUID())).rejects.toMatchObject({ status: 404 });
  } finally { await close(); }
}, 95_000);

it('propone la tecnica richiesta al vero Tutor e sale di un solo indizio alla volta, senza rispondere alla propria domanda', async () => {
  const { project, client, requests, environment, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('La leva');
    const { preferences, version } = await client.getStudyCoach(projectId);
    await client.setStudyCoach(projectId, { commandId: newCommandId(), change: { type: 'preferences', expectedVersion: version,
      preferences: { ...preferences, technique: 'analogy' } } });
    const question = 'Che cosa succede se allunghi il braccio della leva?';
    const asked = await send('Partiamo dal fulcro', { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, question, targetIds: ['a1'], response: { kind: 'free_text' } } });
    expect(requests.at(-1)).toMatch(/analogia/i);
    for (let n = 1; n <= 2; n++) {
      await send(HINT_REQUEST_MESSAGE, explainAnswer(`Un suggerimento alla volta: ${n}.`));
      expect(requests.at(-1)).toContain(`aiuto di livello ${n} su 5`);
      expect((await client.getStudyCoach(projectId)).active?.guidance.hintLevel).toBe(n);
    }
    const entries = (await client.getProject(projectId)).conversation!.entries;
    expect(entries.find((entry) => entry.entryId === asked.entryId)?.open).toBe(true);
    expect(entries.filter((entry) => entry.text === HINT_REQUEST_MESSAGE).map((entry) => entry.replyToEntryId)).toEqual([undefined, undefined]);
    await send('Cambiamo argomento: quale problema nuovo proponi?', explainAnswer('Prova con una carrucola.'));
    const choices = await db.query('SELECT g.hint_level, g.technique FROM study_guidance g JOIN tutor_entries e ON e.id=g.entry_id WHERE g.session_id=$1 ORDER BY e.seq', [sessionId]);
    expect(choices.rows.map((row) => row.hint_level)).toEqual([0, 1, 2, 0]);
    expect(choices.rows[0].technique).toBe('analogy');
  } finally { await db.end(); await close(); }
}, 95_000);
