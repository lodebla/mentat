import type { DatabaseConnection } from '@mentat/db';
import { listLocalRepositories } from './local-repository';

export async function processLocalRepositoryListings(database: DatabaseConnection): Promise<void> {
  const root = process.env.MENTAT_REPOSITORY_ROOT;
  if (!root || process.env.MENTAT_DEPLOYMENT_MODE === 'managed') return;
  const client = await database.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("DELETE FROM local_repository_listings WHERE created_at < now() - interval '1 minute'");
    const requests = await client.query<{ id: string; username: string | null }>(
      `SELECT l.id, a.username FROM local_repository_listings l JOIN accounts a ON a.id = l.account_id
       WHERE l.repositories IS NULL AND a.deactivated_at IS NULL ORDER BY l.created_at LIMIT 10 FOR UPDATE OF l SKIP LOCKED`,
    );
    for (const request of requests.rows) {
      const repositories = request.username ? await listLocalRepositories(root, request.username).catch(() => []) : [];
      await client.query('UPDATE local_repository_listings SET repositories = $2::jsonb WHERE id = $1', [request.id, JSON.stringify(repositories)]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}
