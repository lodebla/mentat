import type { PoolClient } from 'pg';

/** Call within the account-closing transaction before deleting account data. */
export async function invalidateAccountRepositoryImports(client: PoolClient, accountId: string, now: Date): Promise<number> {
  const cancelled = await client.query<{ id: string }>(
    `UPDATE work_items SET status = 'completed', lease_token = NULL, completed_at = $2,
       outcome = '{"status":"cancelled"}'::jsonb
     WHERE account_id = $1 AND work_type = 'import_repository' AND status IN ('accepted', 'running')
     RETURNING id`, [accountId, now],
  );
  const ids = cancelled.rows.map((row) => row.id);
  if (ids.length) {
    await client.query(
      `UPDATE repository_imports SET status = 'cancelled', message = 'Importazione annullata per chiusura account', updated_at = $2, completed_at = $2
       WHERE work_id = ANY($1::uuid[]) AND status IN ('accepted', 'running')`, [ids, now],
    );
    for (const id of ids) await client.query("SELECT pg_notify('repository_import_cancelled', $1)", [id]);
  }
  return ids.length;
}
