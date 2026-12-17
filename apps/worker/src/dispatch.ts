import { randomUUID } from 'node:crypto';
import type { PgBoss } from 'pg-boss';
import type { Clock } from '@mentat/engine';
import { claimWorkForQueue, deliveryForClaimedWork, reorderQueuedPoolPreparations, type DatabaseConnection } from '@mentat/db';
import { recoverInterruptedRepositoryImports } from './repository-import';
import { scheduleUnlockedExercisePools } from './exercise-preparation';

const RECOVERED_WORK_TYPES = ['create_project', 'propose_performances', 'generate_roadmap'];

/**
 * A creation, proposal or roadmap interrupted by a crash goes back to the dispatch, which delivers it with a new job; one whose job ended
 * (failed, expired) without running it is claimed again too. A work whose job is still waiting or held by a live worker stays. Lease-aware:
 * an execution is interrupted only when the database session that holds it is gone, so a dispatcher of one worker recovers the work of
 * another worker that died, while it runs, with no restart and no new command.
 */
export async function recoverInterruptedCreations(database: DatabaseConnection, now: Date): Promise<void> {
  await database.pool.query(`UPDATE worker_executions e SET completed_at = $1, outcome = 'interrupted'
    WHERE e.completed_at IS NULL AND e.work_type = ANY($2::text[])
      AND NOT EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.pid = e.backend_pid AND a.backend_start = e.backend_started_at)`, [now, RECOVERED_WORK_TYPES]);
  await database.pool.query(`UPDATE work_items w SET status = 'accepted', queued_at = NULL, lease_token = NULL
    WHERE w.work_type = ANY($1::text[]) AND w.status = 'running' AND NOT EXISTS (SELECT 1 FROM worker_executions e WHERE e.work_id = w.id AND e.completed_at IS NULL)`,
  [RECOVERED_WORK_TYPES]);
  await database.pool.query(`UPDATE pgboss.job j SET state = 'failed', completed_on = now()
    WHERE j.state = 'active' AND EXISTS (
      SELECT 1 FROM worker_executions e WHERE e.job_id = j.id AND e.outcome = 'interrupted' AND e.work_type = ANY($1::text[])
    )`, [RECOVERED_WORK_TYPES]);
  await database.pool.query(`UPDATE work_items w SET queued_at = NULL
    WHERE w.work_type = ANY($1::text[]) AND w.status = 'accepted' AND w.queued_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM pgboss.job j WHERE j.data->>'workId' = w.id::text AND j.state IN ('created', 'retry', 'active'))`, [RECOVERED_WORK_TYPES]);
}

/** Recovers interrupted creations, schedules the pools of unlocked nodes and delivers every accepted work that no queue holds yet. */
export async function dispatchPending(database: DatabaseConnection, boss: PgBoss, clock: Clock): Promise<void> {
  await recoverInterruptedCreations(database, clock.now());
  // The pool already queued follows the learner's active node, also after a change of node (L3POOL): first, so that the scan and the
  // deliveries of every project never delay it. A job a worker claims between two ticks keeps the priority it had.
  await reorderQueuedPoolPreparations(database.pool);
  await recoverInterruptedRepositoryImports(database);
  await scheduleUnlockedExercisePools(database, () => clock.now());
  const pending = await database.pool.query<{ id: string; work_type: string; priority: string | null }>(
    `SELECT w.id, w.work_type, ep.priority FROM work_items w LEFT JOIN exercise_preparations ep ON ep.work_id=w.id
     JOIN accounts a ON a.id = w.account_id
     WHERE w.status = 'accepted' AND w.queued_at IS NULL AND a.deactivated_at IS NULL
       AND w.work_type IN ('create_project', 'import_repository', 'propose_performances', 'generate_roadmap', 'prepare_exercise', 'generate_artifact', 'refresh_artifact_data')
     ORDER BY CASE WHEN ep.priority='background' THEN 1 ELSE 0 END, w.accepted_seq, w.accepted_at`,
  );
  for (const { id, work_type } of pending.rows) {
    // The list above is only an order: the queue is decided inside the claim, once a concurrent promotion has committed. Each delivery
    // is a new job, so a job of an earlier delivery that pg-boss still keeps never absorbs it.
    await claimWorkForQueue(database.pool, id, clock.now(), async (client) => {
      const { queue, priority } = await deliveryForClaimedWork(client, id, work_type);
      await boss.send(queue, { workId: id }, { id: randomUUID(), retryLimit: 0, priority, db: { executeSql: (text, values) => client.query(text, values) } });
    });
  }
}
