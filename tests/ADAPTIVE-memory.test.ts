import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { projectSchedule, studyMemoryReport } from '../packages/db/src/study-memory';
import { readProjectMemoryPolicy } from '../packages/db/src/memory-policies';
import { readMemoryObservations } from '../packages/db/src/learning-progress';
import { reviewTargetLinks } from '../packages/db/src/related-criteria';
import { studyExperiment, type Observation } from '../packages/db/src/study-experiment';
import { createTestEnvironment } from '../packages/testing/src/index';
import { recordStudyOutcome } from './fixtures/adaptive';

it('misura coppie indipendenti solo con adesione, stesso formato e finestra; non trasforma in errori le risposte mancanti', () => {
  const observations: Observation[] = [];
  for (let i = 0; i < 10; i++) {
    const id = `t${i}`;
    const trial: Observation = { id, targetId: id, conceptId: `c${i}`, targetRevision: '1', answeredAt: '2026-03-01T10:00:00Z', answerSequence: i, level: 2,
      verdict: 'pass', delayDays: null, confidence: null, technique: i % 2 === 0 ? 'retrieval' : 'self_explanation', format: 'open_short',
      transfer: false, difficulty: null, experimentId: 'active', recall: 'success', previous: null };
    const followup: Observation = { ...trial, id: `next${i}`, previous: id, answeredAt: '2026-03-15T10:00:00Z', delayDays: 14,
      technique: null, experimentId: null, recall: i % 2 === 0 ? 'failure' : 'success', verdict: i % 2 === 0 ? 'fail' : 'pass' };
    observations.push(trial, followup);
  }
  expect(studyExperiment(observations, null, false)).toMatchObject({ status: 'off', windows: [] });
  expect(studyExperiment(observations.slice(0, -1), 'active', false)).toMatchObject({ status: 'collecting', sample: 19 });
  expect(studyExperiment(observations, 'active', true).status).toBe('paused');
  const compared = studyExperiment(observations, 'active', false);
  expect(compared.status).toBe('running');
  expect(compared.windows).toMatchObject([{ days: 14, matched: 5, difference: 100 }, { days: 30, matched: 0, difference: null }]);
  expect(studyExperiment(observations, 'new-opt-in', false).windows[0]).toMatchObject({ matched: 0, difference: null });
  for (const change of [{ format: 'completion' }, { delayDays: 24 }, { previous: null }, { targetRevision: '2' }, { recall: null }]) {
    const different = observations.map((v, i) => i === 1 ? { ...v, ...change } : v);
    expect(studyExperiment(different, 'active', false).windows[0]).toMatchObject({ matched: 4, difference: null });
  }
});

it('non cumula il rinvio, non modifica la stabilità, non prolunga un obiettivo debole né un intervallo già scaduto', async () => {
  const environment = await createTestEnvironment({ startWeb: false, startWorker: false });
  const db = createDatabase(environment.databaseUrl).pool;
  const projectId = randomUUID();
  const accountId = randomUUID();
  const origin = Date.parse('2026-02-01T09:00:00Z');
  const at = (hours: number) => new Date(origin + hours * 3_600_000);
  try {
    await db.query(`INSERT INTO accounts (id,email,password_hash,created_at) VALUES ($1,$2,'test',$3)`, [accountId,`${accountId}@example.test`,at(-200)]);
    await db.query(`INSERT INTO projects (id,account_id,topic,status,created_at,updated_at) VALUES ($1,$2,'Area','ready',$3,$3)`,[projectId,accountId,at(-200)]);
    const targets = ['a1','a2','a3'].map((id) => ({ id, conceptId: 'a', requiredLevel: 3, revision: '1', statement: id }));
    await db.query(`INSERT INTO project_roadmaps (project_id,version,status,proposal,performance_version) VALUES ($1,1,'approved',$2,1)`,
      [projectId,{ version: '1', targets, concepts: [{ id: 'a', title: 'Area', estimatedMinutes: 30, prerequisiteIds: [] }], performances: [] }]);
    // Two valid explicit recalls separated by six days; only their persisted timing and ratings feed replay.
    const record = (target: string, when: Date, kind: 'open' | 'recall', pass = true) => recordStudyOutcome(db, projectId, accountId, target, when, kind, pass);
    await record('a1', at(-144), 'recall');
    await record('a1', at(0), 'recall');
    const policy = await readProjectMemoryPolicy(db, projectId);
    const memory = async () => (await (await projectSchedule(db, projectId, await readMemoryObservations(db, projectId), policy)).forTarget('a1','1')).memory;
    const baseline = await memory();
    if (baseline.status !== 'scheduled') throw new Error('Richiami senza calendario');
    await record('a2', at(1), 'open');
    await record('a3', at(2), 'open');
    const adjusted = await memory();
    const hours = Math.min(48, Math.floor((Date.parse(baseline.dueAt) - origin) / 28_800_000));
    expect(hours).toBeGreaterThan(0);
    expect(adjusted).toMatchObject({ dueAt: new Date(Date.parse(baseline.dueAt) + hours * 3_600_000).toISOString(),
      stability: baseline.stability, supportEvidenceIds: baseline.supportEvidenceIds, lastMemoryReviewAt: baseline.lastMemoryReviewAt });
    // A real, saved deferral must move back too. Removing the first edge leaves the second one available, not two delays.
    await db.query(`INSERT INTO target_memory_states(project_id,target_id,target_revision,last_event_seq,memory,policy)
      VALUES ($1,'a1','1',1,$2,$3)`, [projectId,adjusted,policy]);
    const report = await studyMemoryReport(db, projectId, targets, at(3));
    expect(report.links.map((link) => link.extensionHours)).toEqual([0, hours]);
    const revised = targets.map((target) => target.id === 'a1' ? { ...target, revision: '2', statement: 'Nuovo obiettivo' } : target);
    expect((await studyMemoryReport(db, projectId, revised, at(3))).links).toEqual([]);
    expect(report.memory).toMatchObject([{ mode: 'completion', status: 'insufficient' }]);
    const relations = (await db.query(`SELECT work_id FROM study_target_links WHERE project_id=$1 ORDER BY confirmed_at`, [projectId])).rows;
    const stored = async () => (await db.query(`SELECT memory FROM target_memory_states WHERE project_id=$1 AND target_id='a1'`, [projectId])).rows[0].memory;
    for (const { work_id: workId } of relations) {
      await reviewTargetLinks(db, { projectId, accountId, now: at(3), revoke: { workId, targetId: 'a1' } });
      expect(await stored()).toEqual(JSON.parse(JSON.stringify(await memory())));
    }
    expect(await stored()).toMatchObject({ dueAt: baseline.dueAt, stability: baseline.stability });
    expect(await stored()).not.toHaveProperty('deferralEvidenceId');
    await record('a2', new Date(baseline.dueAt), 'open');
    expect(await memory()).toEqual(baseline);
    await record('a3', at(2), 'open');
    expect('deferralEvidenceId' in await memory()).toBe(true);
    await record('a1', at(3), 'recall', false);
    await record('a3', at(4), 'open');
    const weak = await memory();
    expect('deferralEvidenceId' in weak).toBe(false);
    // Two more successes do not restore the influence of a prerequisite contradicted by the explicit recall.
    await record('a1', at(30), 'recall');
    await record('a1', at(90), 'recall');
    const recovered = await memory();
    await record('a3', at(91), 'open');
    expect(await memory()).toEqual(recovered);
    await record('a2', at(92), 'open');
    expect(await memory()).not.toEqual(recovered);
  } finally { await db.end(); await environment.close(); }
}, 40_000);
