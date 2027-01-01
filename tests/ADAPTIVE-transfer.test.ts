import { expect, it } from 'vitest';
import { createDatabase, reviewTargetLinks } from '../packages/db/src/index';
import { readMemoryObservations, readProjectEvidence, readEvidenceValidity } from '../packages/db/src/learning-progress';
import { newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, seedStudyPass, tutorTurnDone } from '../packages/testing/src/index';
import { studyEnvironment } from './fixtures/study';
import { admit, teach } from './fixtures/adaptive';

it('separa il giudizio cieco, il criterio L3 e la previsione. Una contestazione toglie anche i risultati secondari', async () => {
  const requests: string[] = [];
  const reviewer = Promise.withResolvers<void>();
  const { project, client, environment, close } = await studyEnvironment((input) => {
    requests.push(input);
    return { hold: reviewer.promise, name: 'submit_verdict', args: { criteria: [{ id: 'area', met: true, quote: 'lato per lato' }, { id: 'tile', met: true, quote: 'nove pezzi' }], misconceptions: [], flags: [] } };
  });
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, send } = await project('Geometria', { scorePredictions: true });
    await send('Partiamo.', teach('Conta i quadratini.'), teach('Ricontrolla i lati.'), teach('Confronta le figure.'));
    await admit(db, projectId, 'a2');
    const first = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 'a2' });
    const answer = { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['two'] } } as const;
    await expect(client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: first, answer, confidence: 0 })).rejects.toMatchObject({ status: 400 });
    expect(await client.getExercise(projectId, first)).toMatchObject({ phase: 'awaiting_answer', selfAssessment: 'difficulty' });
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: first, answer });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: first, choice: 'skip' });
    await expect.poll(async () => (await client.getExercise(projectId, first)).phase, { timeout: 15_000 }).toBe('evaluated');
    await tutorTurnDone(client, projectId, 15_000);
    const accountId = (await db.query('SELECT account_id FROM projects WHERE id=$1', [projectId])).rows[0].account_id;
    const ctx = { projectId, accountId, now: environment.clock.now() };
    await db.query(`UPDATE project_roadmaps SET proposal=jsonb_set(proposal,'{targets,0,requiredLevel}','3'::jsonb) WHERE project_id=$1 AND status='approved'`, [projectId]);
    const workId = await admit(db, projectId, 'a1', 'open');
    const target = { workId, targetId: 'a2', targetRevision: '1', verified: true as const };
    await expect(reviewTargetLinks(db, { ...ctx, check: { ...target, probability: 0.9 } })).rejects.toThrow(/90%/);
    await expect(reviewTargetLinks(db, { ...ctx, check: { ...target, targetId: 'b1', probability: 1 } })).rejects.toThrow(/candidati/);
    await expect(reviewTargetLinks(db, { ...ctx, check: { ...target, criterionId: 'area', level: 3 } })).rejects.toThrow(/applicazione/);
    const list = JSON.parse(await environment.runCli(['target-links', 'list', projectId]));
    expect(list).toContainEqual(expect.objectContaining({ workId, targetId: 'a1' }));
    const direct = { ...target, criterionId: 'area', level: 2 as const };
    expect(JSON.parse(await environment.runCli(['target-links','confirm',projectId,JSON.stringify(direct)]))).toMatchObject({ confirmed: true, targetId: 'a2' });
    await reviewTargetLinks(db, { ...ctx, check: { ...target, targetId: 'a3', probability: 0.95 } });
    await seedStudyPass(environment.databaseUrl, { projectId, targetId: 'a1', level: 2 });
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 'a1' }, 12_000);
    expect(await client.getExercise(projectId, exerciseId)).toMatchObject({ phase: 'awaiting_answer', selfAssessment: 'confidence', item: { itemId: workId } });
    expect.soft(JSON.stringify(list)).not.toContain('Due quadrati di lato tre, nove pezzi ciascuno.');
    await expect(reviewTargetLinks(db, { ...ctx, check: direct })).rejects.toThrow(/candidati/);
    const command = { commandId: newCommandId(), exerciseId, confidence: 83, answer: { kind: 'answer' as const,
      response: { type: 'open_short', text: 'Area: lato per lato. Due quadrati di lato tre, nove pezzi ciascuno.' } } };
    await expect(client.submitExerciseAnswer(projectId, { ...command, confidence: 101 })).rejects.toThrow();
    const receipt = await client.submitExerciseAnswer(projectId, command);
    expect(await client.submitExerciseAnswer(projectId, command)).toEqual(receipt);
    await expect(client.submitExerciseAnswer(projectId, { ...command, commandId: newCommandId(), confidence: 84 })).rejects.toMatchObject({ status: 409 });
    expect((await client.getStudyCoach(projectId)).active!.guidance).toMatchObject({ calibration: { count: 0 }, transfer: { count: 0, rate: null } });
    await expect(client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' })).rejects.toMatchObject({ status: 409 });
    reviewer.resolve();
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 20_000 }).toBe('evaluated');
    expect(requests.length).toBe(1);
    expect(await client.getExercise(projectId, exerciseId)).toMatchObject({ selfAssessment: 'confidence', confidence: 83 });
    expect(requests[0]).not.toMatch(/"confidence"|83%|"probability"|"verified"/);
    const view = await client.getStudyCoach(projectId);
    expect(view.active!.guidance.calibration).toEqual({ count: 1, expected: 83, observed: 100, signedGap: -17 });
    expect(view.active!.guidance.transfer).toEqual({ count: 1, successes: 1, partials: 0, rate: 100 });
    await client.updateAccount(accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
    const diagnostics = await client.getTesterPoolDiagnostics(projectId);
    expect.soft(diagnostics.items.find((item) => item.itemId === workId)?.signal).toMatchObject({ evidences: 1, passes: 1 });
    expect(view.links).toEqual(expect.arrayContaining([
      expect.objectContaining({ exerciseId, sourceTargetId: 'a1', sourceStatement: 'Alfa 1', sourceOutcome: 'pass',
        targetId: 'a2', targetStatement: 'Alfa 2', outcome: 'pass', criterion: 'area', level: 2 }),
      expect.objectContaining({ exerciseId, targetId: 'a3', outcome: null, level: null, extensionHours: 0 }),
    ]));
    const select = async () => (await readProjectEvidence(db, projectId)).filter((e) => e.administrationId === exerciseId);
    const evidence = await select();
    expect(evidence.map((e) => [e.targetId,e.verdict,e.level])).toEqual([['a1','pass',3], ['a2','pass',2]]);
    expect((await readMemoryObservations(db, projectId)).filter((e) => e.administrationId === exerciseId)).toHaveLength(1);
    await tutorTurnDone(client, projectId, 15_000);
    expect(JSON.parse(await environment.runCli(['target-links','confirmed',projectId]))).toEqual(expect.arrayContaining([
      expect.objectContaining({ workId, targetId: 'a3', deferredUntil: null }), expect.objectContaining({ workId, targetId: 'a2', deferredUntil: null }),
    ]));
    expect(JSON.parse(await environment.runCli(['target-links','revoke',projectId,workId,'a3']))).toEqual({ revoked: true, workId, targetId: 'a3' });
    expect((await client.getStudyCoach(projectId)).links.map((link) => link.targetId)).toEqual(['a2']);
    expect(await select()).toEqual(evidence);
    await expect(reviewTargetLinks(db, { ...ctx, revoke: { workId,targetId: 'a3' } })).rejects.toThrow(/non trovata/);
    // The linked L2 counts for the level of a2. Its item belongs to a1, so it cannot set the difficulty of a2.
    const followUp = await admit(db, projectId, 'a2', 'recall');
    const nextId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 'a2' }, 12_000);
    expect((await client.getExercise(projectId, nextId)).item?.itemId).toBe(followUp);
    await client.contestEvaluation(projectId, { commandId: newCommandId(), exerciseId, reason: 'Ricontrollare il criterio' });
    const validity = await readEvidenceValidity(db, projectId, await select());
    expect(evidence.map((e) => validity.get(e.id))).toEqual(['contested','contested']);
    const after = await client.getStudyCoach(projectId);
    expect(after.links).toEqual([]);
    expect(after.active!.guidance.transfer.count).toBe(0);
    expect(after.active!.guidance.calibration.count).toBe(0);
  } finally { reviewer.resolve(); await db.end(); await close(); }
}, 95_000);

it('un client senza controllo non apre una seconda domanda. Una probabilità A04 resta visibile ma fuori dalla media dei punti', async () => {
  const { project, client, environment, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, send } = await project('Stima del punteggio', { scorePredictions: true });
    await send('Partiamo.', teach('Controlla i lati.'), teach('Prova un’altra figura.'), teach('Ripensa al prodotto.'));
    const workId = await admit(db, projectId, 'a1');
    const historical = newCommandId();
    await db.query(`INSERT INTO exercise_administrations (id,account_id,project_id,item,target_id,target_revision,shown_at,target_statement)
      SELECT $1,p.account_id,p.id,e.final_item,e.target_id,e.target_revision,now(),e.target_statement
      FROM exercise_preparations e JOIN projects p ON p.id=e.project_id WHERE e.work_id=$2`, [historical, workId]);
    const answer = { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['two'] } } as const;
    async function evaluated(id: string) {
      await expect.poll(async () => (await client.getExercise(projectId, id)).phase, { timeout: 15_000 }).toBe('evaluated');
      await tutorTurnDone(client, projectId, 15_000);
      return client.getExercise(projectId, id);
    }
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: historical, answer, confidence: 97 });
    const probability = await evaluated(historical);
    expect(probability).toMatchObject({ confidence: 97, evidence: { outcome: 'fail' } });
    expect(probability).not.toHaveProperty('selfAssessment');
    expect((await readMemoryObservations(db, projectId)).map((row) => row.administrationId)).toContain(historical);
    expect((await client.getStudyCoach(projectId)).active!.guidance.calibration.count).toBe(0);

    await admit(db, projectId, 'a2');
    const first = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 'a2' });
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: first, answer });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: first, choice: 'easy' });
    expect(await evaluated(first)).toMatchObject({ selfAssessment: 'difficulty', confidence: 'not_asked', difficulty: { value: 'easy' } });
    await admit(db, projectId, 'a1', 'binary');
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 'a1' });
    expect(await client.getExercise(projectId, exerciseId)).toMatchObject({ phase: 'awaiting_answer', selfAssessment: 'confidence' });
    const command = { commandId: newCommandId(), exerciseId, answer: { kind: 'answer' as const, response: { type: 'true_false', selectedOptionId: 'yes' } } };
    const receipt = await client.submitExerciseAnswer(projectId, command);
    expect(await evaluated(exerciseId)).toMatchObject({ confidence: 'not_asked', difficulty: { reason: 'not_asked' }, evidence: { outcome: 'pass' } });
    expect(await client.submitExerciseAnswer(projectId, command)).toEqual(receipt);
    await expect(client.submitExerciseAnswer(projectId, { ...command, confidence: 0, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    await expect(client.closeExerciseDifficulty(projectId, { exerciseId, choice: 'skip', commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    expect((await client.getStudyCoach(projectId)).active!.guidance.calibration.count).toBe(0);
    expect((await client.getPersonalDashboard({ projectId })).experience.perceivedDifficulty).toMatchObject({ easy: 1, sampleSize: 1, skipped: 0, uncertain: 0 });
  } finally { await db.end(); await close(); }
}, 95_000);

it('l’allenamento saltato e una copia con nuovi spazi non sono prime applicazioni, neppure dopo una contestazione', async () => {
  const { project, client, environment, close } = await studyEnvironment(() => ({
    name: 'submit_verdict', args: { criteria: [{ id: 'area', met: true, quote: 'lato per lato' }, { id: 'tile', met: true, quote: 'nove pezzi' }], misconceptions: [], flags: [] },
  }));
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Pavimenti');
    await send('Partiamo.', teach('Conta i quadratini.'));
    await db.query(`UPDATE project_roadmaps SET proposal=jsonb_set(proposal,'{targets,0,requiredLevel}','3'::jsonb) WHERE project_id=$1 AND status='approved'`, [projectId]);
    const { focus, conversation } = await client.getProject(projectId);
    const turnId = conversation!.turnId!;
    const prepare = async (prompt: string, kind: 'choice' | 'open') => {
      const id = await admit(db, projectId, 'a1', kind);
      await db.query(`UPDATE exercise_preparations SET final_item=jsonb_set(final_item,'{prompt}',to_jsonb($2::text)) WHERE work_id=$1`, [id, prompt]);
      return id;
    };
    const graded = async (prompt: string) => {
      const workId = await prepare(prompt, 'open');
      const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 'a1' }, 15_000);
      expect((await client.getExercise(projectId, exerciseId)).item?.itemId).toBe(workId);
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId,
        answer: { kind: 'answer', response: { type: 'open_short', text: 'Uso lato per lato. Servono nove pezzi.' } } });
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
      await expect.poll(() => client.getExercise(projectId, exerciseId), { timeout: 20_000 }).toMatchObject({ phase: 'evaluated', evidence: { outcome: 'pass' } });
      await tutorTurnDone(client, projectId, 15_000);
      return exerciseId;
    };
    const transfer = async () => (await client.getStudyCoach(projectId)).active!.guidance.transfer;
    const practiced = 'Quante piastrelle servono per un quadrato di lato tre?';
    await admit(db, projectId, 'a1', 'reserve');
    const choice = await prepare(practiced, 'choice');
    await client.waitingPractice(projectId, { commandId: newCommandId(), action: 'practice', sessionId, turnId,
      targetId: 'a1', targetRevision: '1', expectedActivationVersion: focus.activationVersion });
    const practice = await client.getWaitingPractice(projectId, { sessionId });
    if (practice.state !== 'question') throw new Error('Allenamento non disponibile');
    expect(practice.item.itemId).toBe(choice);
    await client.waitingPractice(projectId, { commandId: newCommandId(), action: 'skip', practiceId: practice.practiceId, sessionId, turnId });
    await seedStudyPass(environment.databaseUrl, { projectId, targetId: 'a1', level: 2 });
    await graded(practiced);
    expect((await transfer()).count).toBe(0);
    const first = await graded('Come dividi 18 piastrelle in due quadrati?');
    expect(await transfer()).toMatchObject({ count: 1, successes: 1 });
    await graded('COME dividi 18\u00a0piastrelle in due quadrati?\n');
    expect((await transfer()).count).toBe(1);
    await client.contestEvaluation(projectId, { commandId: newCommandId(), exerciseId: first, reason: 'Verificare il calcolo' });
    expect(await transfer()).toMatchObject({ count: 0, rate: null });
  } finally { await db.end(); await close(); }
}, 95_000);
