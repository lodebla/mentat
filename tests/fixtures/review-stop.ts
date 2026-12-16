import { randomUUID } from 'node:crypto';
import type { DatabaseConnection } from '../../packages/db/src/index';

/** A stop still present after the learner deleted the two exercises whose contestations triggered it. */
export async function markForReview(database: DatabaseConnection, projectId: string, targetId: string, now: Date): Promise<void> {
  const chain = ['original', 'replacement'].map((itemId) => ({ itemId, reason: null, retiredAt: now.toISOString(), supportDeleted: true }));
  await database.pool.query(
    `INSERT INTO target_reviews (project_id, target_id, target_revision, level, chain, event_id, marked_at) VALUES ($1, $2, '1', 2, $3::jsonb, $4, $5)`,
    [projectId, targetId, JSON.stringify(chain), randomUUID(), now],
  );
}
