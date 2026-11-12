import type { Pool } from 'pg';

export async function getActiveAdministratorAccountId(pool: Pool): Promise<string | null> {
  const result = await pool.query<{ id: string }>(
    'SELECT id FROM accounts WHERE is_admin = true AND deactivated_at IS NULL ORDER BY created_at, id LIMIT 1',
  );
  return result.rows[0]?.id ?? null;
}
