import type { Pool } from 'pg';

/**
 * SHARE: whether the administrator's personal provider link (the ChatGPT subscription) also serves the accounts that have not linked
 * their own. No row: extended, the default. The account that serves a call is resolved by `CredentialVault.oauthCredentialOwner`.
 */
export async function getProviderSharing(pool: Pool): Promise<{ readonly extendToAccounts: boolean }> {
  const result = await pool.query<{ extend_to_accounts: boolean }>('SELECT extend_to_accounts FROM provider_sharing WHERE singleton');
  return { extendToAccounts: result.rows[0]?.extend_to_accounts ?? true };
}

export async function setProviderSharing(pool: Pool, extendToAccounts: boolean): Promise<void> {
  await pool.query(
    `INSERT INTO provider_sharing (singleton, extend_to_accounts) VALUES (true, $1)
     ON CONFLICT (singleton) DO UPDATE SET extend_to_accounts = EXCLUDED.extend_to_accounts`,
    [extendToAccounts],
  );
}
