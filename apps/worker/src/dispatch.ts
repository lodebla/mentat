import { randomUUID } from 'node:crypto';
import type { PgBoss } from 'pg-boss';
import type { Clock } from '@mentat/engine';
import { claimWorkForQueue, deliveryForClaimedWork, queueForWorkType, reorderQueuedPoolPreparations, type DatabaseConnection } from '@mentat/db';
import { recoverInterruptedRepositoryImports } from './repository-import';
import { scheduleUnlockedExercisePools } from './exercise-preparation';

/** Schedules the pools of unlocked nodes and delivers every accepted work that no queue holds yet. */
export async function dispatchPending(database: DatabaseConnection, boss: PgBoss, clock: Clock): Promise<void> {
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
    if (work_type === 'propose_performances' || work_type === 'import_repository' || work_type === 'generate_roadmap' || work_type === 'prepare_exercise' || work_type === 'generate_artifact' || work_type === 'refresh_artifact_data') {
      // The list above is only an order: the queue is decided inside the claim, once a concurrent promotion has committed.
      await claimWorkForQueue(database.pool, id, clock.now(), async (client) => {
        const { queue, priority } = await deliveryForClaimedWork(client, id, work_type);
        await boss.send(queue, { workId: id }, { id: randomUUID(), retryLimit: 0, priority, db: { executeSql: (text, values) => client.query(text, values) } });
      });
      continue;
    }
    await boss.send(queueForWorkType(work_type), { workId: id }, { id, retryLimit: 0, priority: work_type === 'create_project' ? 1 : -1 });
    await database.pool.query(
      `UPDATE work_items SET queued_at = COALESCE(queued_at, $2) WHERE id = $1`,
      [id, clock.now()],
    );
  }
}
