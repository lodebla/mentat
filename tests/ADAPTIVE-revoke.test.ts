import { expect, it } from 'vitest';
import { createDatabase, reviewTargetLinks } from '../packages/db/src/index';
import { calculateProjectLearning, readMemoryObservations } from '../packages/db/src/learning-progress';
import { readProjectMemoryPolicy } from '../packages/db/src/memory-policies';
import { projectSchedule } from '../packages/db/src/study-memory';
import { studyEnvironment } from './fixtures/study';
import { recordStudyOutcome } from './fixtures/adaptive';

it('revocare il criterio non soddisfatto ripristina il rinvio valido e ritira il sostegno dalla lettura del progetto', async () => {
  const { project, client, environment, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId } = await project('Misure');
    const accountId = (await db.query('SELECT account_id FROM projects WHERE id=$1', [projectId])).rows[0].account_id;
    const now = environment.clock.now();
    const at = (hours: number) => new Date(now.getTime() + hours * 3_600_000);
    await recordStudyOutcome(db, projectId, accountId, 'a1', at(-148), 'recall');
    await recordStudyOutcome(db, projectId, accountId, 'a1', at(-4), 'recall');
    await recordStudyOutcome(db, projectId, accountId, 'a2', at(-3), 'open');
    await recordStudyOutcome(db, projectId, accountId, 'a3', at(-2), 'open', false);
    const { work_id: workId } = (await db.query(`UPDATE study_target_links l SET criterion_id='area', assessed_level=2, probability=NULL
      FROM exercise_preparations p WHERE p.work_id=l.work_id AND p.project_id=$1 AND p.target_id='a3' RETURNING l.work_id`, [projectId])).rows[0];
    const { id: creditId } = (await db.query('UPDATE study_credits SET met=false WHERE work_id=$1 RETURNING id', [workId])).rows[0];
    const policy = await readProjectMemoryPolicy(db, projectId);
    const schedule = await projectSchedule(db, projectId, await readMemoryObservations(db, projectId), policy);
    const { memory } = await schedule.forTarget('a1', '1');
    expect(memory).not.toHaveProperty('deferralEvidenceId');
    await db.query(`INSERT INTO target_memory_states(project_id,target_id,target_revision,last_event_seq,memory,policy)
      VALUES ($1,'a1','1',1,$2,$3)`, [projectId, memory, policy]);
    const learning = await calculateProjectLearning(db, projectId, now);
    await db.query('INSERT INTO project_learning_cache(project_id,last_event_seq,learning) VALUES ($1,1,$2)', [projectId, learning]);
    const support = async () => {
      const view = (await client.getProject(projectId)).learning as unknown as NonNullable<typeof learning>;
      return view.projections.targets.find((target) => target.targetId === 'a1')!.support.evidenceIds;
    };
    expect(await support()).toContain(creditId);
    await reviewTargetLinks(db, { projectId, accountId, now, revoke: { workId, targetId: 'a1' } });
    expect.soft(await support()).not.toContain(creditId);
    const report = await client.getStudyCoach(projectId);
    const hours = report.links.find((link) => link.sourceTargetId === 'a2')!.extensionHours;
    expect(hours).toBeGreaterThan(0);
    const confirmed = JSON.parse(await environment.runCli(['target-links', 'confirmed', projectId]));
    expect(confirmed).toEqual([expect.objectContaining({ targetId: 'a1', deferredUntil: report.deferrals[0]!.dueAt })]);
    const stored = await db.query(`SELECT memory FROM target_memory_states WHERE project_id=$1 AND target_id='a1'`, [projectId]);
    expect(stored.rows[0].memory.dueAt).toBe(new Date(Date.parse(memory.dueAt!) + hours * 3_600_000).toISOString());
  } finally { await db.end(); await close(); }
}, 95_000);
