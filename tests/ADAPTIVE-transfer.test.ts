import { expect, it } from 'vitest';
import { createDatabase, reviewTargetLinks } from '../packages/db/src/index';
import { readMemoryObservations, readProjectEvidence, readEvidenceValidity } from '../packages/db/src/learning-progress';
import { newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, seedStudyPass, tutorTurnDone } from '../packages/testing/src/index';
import { studyEnvironment } from './fixtures/study';
import { admit, teach } from './fixtures/adaptive';

it('separa il giudizio cieco, il criterio L3 e la previsione. Una contestazione toglie anche i risultati secondari', async () => {
  const requests: string[] = [];
  const { project, client, environment, close } = await studyEnvironment((input) => {
    requests.push(input);
    return { name: 'submit_verdict', args: { criteria: [{ id: 'area', met: true, quote: 'lato per lato' }, { id: 'tile', met: true, quote: 'nove pezzi' }], misconceptions: [], flags: [] } };
  });
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, send } = await project('Geometria');
    await send('Partiamo.', teach('Conta i quadratini.'));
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
    expect((await client.getExercise(projectId, exerciseId)).item?.itemId).toBe(workId);
    expect.soft(JSON.stringify(list)).not.toContain('Due quadrati di lato tre, nove pezzi ciascuno.');
    await expect(reviewTargetLinks(db, { ...ctx, check: direct })).rejects.toThrow(/candidati/);
    const command = { commandId: newCommandId(), exerciseId, confidence: 83, answer: { kind: 'answer' as const,
      response: { type: 'open_short', text: 'Area: lato per lato. Due quadrati di lato tre, nove pezzi ciascuno.' } } };
    await expect(client.submitExerciseAnswer(projectId, { ...command, confidence: 101 })).rejects.toThrow();
    const receipt = await client.submitExerciseAnswer(projectId, command);
    expect(await client.submitExerciseAnswer(projectId, command)).toEqual(receipt);
    await expect(client.submitExerciseAnswer(projectId, { ...command, commandId: newCommandId(), confidence: 84 })).rejects.toMatchObject({ status: 409 });
    expect((await client.getStudyCoach(projectId)).active!.guidance.calibration.count).toBe(0);
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 20_000 }).toBe('evaluated');
    expect(requests.length).toBe(1);
    expect(requests[0]).not.toMatch(/"confidence"|83%|"probability"|"verified"/);
    const view = await client.getStudyCoach(projectId);
    expect(view.active!.guidance.calibration).toEqual({ count: 1, expected: 83, observed: 100, signedGap: -17 });
    expect(view.active!.guidance.transfer).toEqual({ count: 1, successes: 1, rate: 100 });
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
      expect.objectContaining({ workId, targetId: 'a3' }), expect.objectContaining({ workId, targetId: 'a2' }),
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
  } finally { await db.end(); await close(); }
}, 95_000);
