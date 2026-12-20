import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { projectSchedule, studyMemoryReport } from '../packages/db/src/study-memory';
import { readProjectMemoryPolicy } from '../packages/db/src/memory-policies';
import { readMemoryObservations } from '../packages/db/src/learning-progress';
import { studyExperiment, type Observation } from '../packages/db/src/study-experiment';
import { createTestEnvironment } from '../packages/testing/src/index';
import { admit } from './fixtures/adaptive';

it('misura coppie indipendenti solo con adesione, stesso formato e finestra; non trasforma in errori le risposte mancanti', () => {
  const observations: Observation[] = [];
  for (let i = 0; i < 10; i++) {
    const id = `t${i}`;
    const trial: Observation = { id, targetId: id, conceptId: `c${i}`, targetRevision: '1', answeredAt: '2026-03-01T10:00:00Z', level: 2,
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
    async function record(source: string, when: Date, kind: 'open' | 'recall', pass = true) {
      const workId = await admit(db, projectId, source, kind);
      const id = randomUUID();
      const run = randomUUID();
      const evaluation = randomUUID();
      const answer = { kind: 'answer', response: kind === 'open' ? { type: 'open_short', text: 'Nove pezzi' }
        : { type: 'completion', answers: [{ spaceId: 'formula', value: pass ? 'lato per lato' : 'lato più lato' }] } };
      await db.query(`INSERT INTO exercise_administrations (id,account_id,project_id,item,target_id,target_revision,shown_at,target_statement,
        evaluation_status,answer,answered_at,answer_event_id,difficulty_status,perceived_difficulty,difficulty_reported_at)
        SELECT $1,$2,project_id,final_item,target_id,target_revision,$3,'Area','evaluated',$4,$3,$5,'recorded','easy',$3 FROM exercise_preparations WHERE work_id=$6`,
      [id,accountId,when,answer,randomUUID(),workId]);
      await db.query(`INSERT INTO work_items (id,account_id,command_id,project_id,work_type,status,accepted_seq,accepted_at,completed_at)
        VALUES ($1,$2,$1,$3,'evaluate_exercise','completed',1,$4,$4)`, [evaluation,accountId,projectId,when]);
      await db.query(`INSERT INTO exercise_evaluation_runs (id,exercise_id,work_id,cycle_number,status,created_at,closed_at)
        VALUES ($1,$2,$3,1,'evaluated',$4,$4)`, [run,id,evaluation,when]);
      const evidenceId = randomUUID();
      await db.query(`INSERT INTO exercise_evidences (id,exercise_id,evaluation_run_id,account_id,project_id,target_id,target_revision,outcome,
        criteria,detail,answered_at,engine_version,policy_version,created_at,recall_outcome,fsrs_rating,recall_rule_version,scheduler_policy_version)
        SELECT $1,$2,$3,$4,p.id,$5,'1',$6,'[]','{}',$7,'seeded','seeded',$7,$8,$9,m.recall_rule_version,m.version
        FROM projects p JOIN memory_policies m ON m.version=p.memory_policy_version WHERE p.id=$10`,
      [evidenceId,id,run,accountId,source,pass ? 'pass' : 'fail',when,kind === 'open' ? 'not_measured' : pass ? 'success' : 'failure',
        kind === 'open' ? null : pass ? 3 : 1,projectId]);
      if (kind === 'open') {
        await db.query(`INSERT INTO study_target_links (work_id,project_id,target_id,target_revision,probability,confirmed_at) VALUES ($1,$2,'a1','1',0.98,$3)`, [workId,projectId,at(-2)]);
        await db.query(`INSERT INTO study_credits (id,evidence_id,work_id,target_id) VALUES ($1,$2,$3,'a1')`, [randomUUID(),evidenceId,workId]);
      }
    }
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
    const report = await studyMemoryReport(db, projectId);
    expect(report.links.map((link) => link.extensionHours)).toEqual([0, hours]);
    expect(report.memory).toMatchObject([{ mode: 'completion', status: 'insufficient' }]);
    await db.query('DELETE FROM study_target_links WHERE project_id=$1', [projectId]);
    await record('a2', new Date(baseline.dueAt), 'open');
    expect(await memory()).toEqual(baseline);
    await record('a1', at(3), 'recall', false);
    await record('a3', at(4), 'open');
    const weak = await memory();
    await db.query('DELETE FROM study_target_links WHERE project_id=$1', [projectId]);
    expect(weak).toEqual(await memory());
  } finally { await db.end(); await environment.close(); }
}, 40_000);
