import { randomUUID } from 'node:crypto';
import { createDatabase, readConversation } from '../packages/db/src/index';
import { expect, it } from 'vitest';
import { HINT_REQUEST_MESSAGE, type Conversation } from '../packages/contract/src/index';
import { newCommandId } from '../packages/sdk/src/index';
import { studyEnvironment } from './fixtures/study';
import { administeredExerciseId } from '../packages/testing/src/index';
import { admit, recordStudyOutcome, teach } from './fixtures/adaptive';
import { artifactAnswer, explainAnswer } from './e2e/support/fixtb-study';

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

it('segna come indizio la domanda guida chiesta con «Un indizio», non la domanda neutra né la spiegazione che segue', async () => {
  const { project, client, environment, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, send } = await project('Il piano inclinato');
    const neutral = 'Che cosa cambia se il piano è più ripido?';
    const asked = await send('Partiamo', { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: neutral }, question: neutral, targetIds: ['a1'], response: { kind: 'free_text' } } });
    const guide = 'Pensa alla componente del peso lungo il piano: cresce o cala?';
    const hinted = await send(HINT_REQUEST_MESSAGE, { name: 'ask', args: { conceptId: 'a', intent: 'Guidare', presentation: { message: guide }, question: guide, targetIds: ['a1'], response: { kind: 'free_text' } } });
    const later = await send('Ora ci provo da solo', explainAnswer('Va bene, prova.'));
    const conversation = (await client.getProject(projectId)).conversation!;
    const shown = (entryId: string) => conversation.entries.find((entry) => entry.entryId === entryId)!;
    expect(shown(hinted.entryId)).toMatchObject({ action: 'ask', text: guide, nodeId: 'a', hint: true });
    expect(shown(asked.entryId)).toMatchObject({ action: 'ask', text: neutral, nodeId: 'a' });
    expect(shown(asked.entryId)).not.toHaveProperty('hint');
    expect(shown(later.entryId)).not.toHaveProperty('hint');
    // A free reply the Tutor gave no verdict on is only a candidate: the explanation after it is not feedback on an answer.
    expect(shown(later.entryId)).not.toHaveProperty('feedbackNodeId');
    expect(conversation.entries.filter((entry) => 'questionNodeId' in entry)).toEqual([]);
    expect(conversation.entries.filter((entry) => entry.hint).map((entry) => entry.entryId)).toEqual([hinted.entryId]);
    expect(JSON.stringify(conversation)).not.toMatch(/hint_?level/i);
    // The Tutor's own context (the whole log) carries no mark of the hint.
    const whole = await readConversation(db, projectId, undefined, 'all') as Conversation;
    expect(whole.entries.map((entry) => entry.entryId)).toEqual(expect.arrayContaining([asked.entryId, hinted.entryId, later.entryId]));
    expect(whole.entries.filter((entry) => 'hint' in entry || 'questionNodeId' in entry || 'feedbackNodeId' in entry)).toEqual([]);
  } finally { await db.end(); await close(); }
}, 95_000);

it('attribuisce la prova solo a una previsione confermata prima dell’esercizio, non a un indizio o a una conferma tardiva', async () => {
  const { project, client, environment, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    for (const sequence of ['prima', 'indizio', 'dopo']) {
      const { projectId, sessionId, send } = await project(`Area ${sequence}`);
      const { preferences, version } = await client.getStudyCoach(projectId);
      await client.setStudyCoach(projectId, { commandId: newCommandId(), change: { type: 'preferences', expectedVersion: version,
        preferences: { ...preferences, technique: 'prediction' } } });
      await send('Partiamo.', teach('Conta i quadratini.'));
      const prediction = await send('Cosa succede se cambio il lato?', artifactAnswer('Prova a prevedere.', {
        type: 'predict', question: 'Se raddoppia il lato, come cambia l’area?', options: ['Raddoppia', 'Quadruplica'],
        reveal: { text: 'Quadruplica, perché raddoppiano entrambi i fattori.' },
      }));
      const confirm = () => client.recordArtifactInteraction(projectId, {
        commandId: newCommandId(), sessionId, artifactId: prediction.artifacts![0]!.artifactId, choice: 1,
      });
      if (sequence !== 'dopo') await confirm();
      if (sequence === 'indizio') await send(HINT_REQUEST_MESSAGE, explainAnswer('Guarda le righe del quadrato.'));
      await admit(db, projectId, 'a1');
      const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 'a1' }, 12_000);
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, confidence: 80,
        answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['one'] } } });
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 15_000 }).toBe('evaluated');
      if (sequence === 'dopo') await confirm();
      const { guidance } = (await client.getStudyCoach(projectId)).active!;
      expect(guidance.calibration.count, sequence).toBe(1);
      expect(guidance.outcomes.find((result) => result.technique === 'prediction')?.count ?? 0, sequence).toBe(sequence === 'prima' ? 1 : 0);
    }
  } finally { await db.end(); await close(); }
}, 95_000);

it.each(['revoca', 'allenamenti'])('applica alla risposta sperimentale in volo solo cambi pertinenti: %s', async (change) => {
  const { project, client, requests, environment, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  const gate = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, begin } = await project('Le superfici');
    const row = (await db.query('SELECT account_id, created_at FROM projects WHERE id=$1', [projectId])).rows[0];
    for (let n = 20; n > 0; n--) {
      await recordStudyOutcome(db, projectId, row.account_id, 'a3', new Date(row.created_at.getTime() - n * 86_400_000), 'recall');
    }
    const { preferences, version } = await client.getStudyCoach(projectId);
    await client.setStudyCoach(projectId, { commandId: newCommandId(), change: { type: 'preferences', expectedVersion: version,
      preferences: { ...preferences, experiment: true } } });
    expect((await client.getStudyCoach(projectId)).experiment.status).toBe('running');
    const count = requests.length;
    const message = 'Il metro quadrato è una misura di superficie.';
    await begin('Come si misura un’area?', { ...explainAnswer(message), hold: gate.promise });
    await expect.poll(() => requests.length).toBeGreaterThan(count);
    const turnId = (await client.getProject(projectId)).conversation!.turnId;
    const revoked = change === 'revoca';
    await client.setStudyCoach(projectId, { commandId: newCommandId(), change: { type: 'preferences', expectedVersion: version+1,
      preferences: revoked ? preferences : { ...preferences, experiment: true, waitingEnabled: !preferences.waitingEnabled } } });
    gate.resolve();
    await expect.poll(async () => (await db.query('SELECT status FROM tutor_turns WHERE id=$1', [turnId])).rows[0].status,
      { timeout: 15_000 }).toBe(revoked ? 'failed' : 'completed');
    expect((await db.query(`SELECT raw_output->'studySuggestion'->>'experimentId' AS arm,partial_text FROM provider_attempts
      WHERE tutor_turn_id=$1 AND raw_output IS NOT NULL`, [turnId])).rows).toMatchObject([{ arm: expect.any(String), partial_text: null }]);
    expect((await db.query('SELECT 1 FROM study_guidance WHERE session_id=$1 AND experiment_id IS NOT NULL', [sessionId])).rows).toHaveLength(revoked ? 0 : 1);
    const delivered = (await client.getProject(projectId)).conversation!.entries.some((entry) => entry.text === message);
    expect(delivered).toBe(!revoked);
  } finally { gate.resolve(); await db.end(); await close(); }
}, 95_000);
