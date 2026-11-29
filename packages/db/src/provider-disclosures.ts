import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

const disclosurePolicyVersion = 'provider-disclosure-v1';
type Queryable = Pool | PoolClient;

interface CurrentDisclosureRow {
  role: string;
  model_config_id: string;
  provider: string;
  api: string;
  access_mode: string;
  model: string;
  endpoint_credential_id: string | null;
  verification_status: string;
  conditions_summary: string | null;
  endpoint_ciphertext: string | null;
}

interface DisclosureConfigRow extends Omit<CurrentDisclosureRow, 'conditions_summary' | 'endpoint_ciphertext'> {
  endpoint_conditions_summary: string | null;
  endpoint_ciphertext: string | null;
}

export interface ProviderDisclosureRecord {
  readonly role: string;
  readonly modelConfigId: string;
  readonly provider: string;
  readonly api: string;
  readonly accessMode: string;
  readonly model: string;
  readonly verificationStatus: string;
  readonly conditionsSummary: string | null;
  readonly disclosureId: string;
  readonly acknowledgedAt: string | null;
}

function disclosureId(row: CurrentDisclosureRow): string {
  return createHash('sha256').update(JSON.stringify([
    disclosurePolicyVersion,
    row.role,
    row.model_config_id,
    row.provider,
    row.api,
    row.access_mode,
    row.model,
    row.conditions_summary,
    row.endpoint_ciphertext,
  ])).digest('hex');
}

function publicDisclosure(row: CurrentDisclosureRow, acknowledgedAt: Date | null): ProviderDisclosureRecord {
  return {
    role: row.role,
    modelConfigId: row.model_config_id,
    provider: row.provider,
    api: row.api,
    accessMode: row.access_mode,
    model: row.model,
    verificationStatus: row.verification_status,
    conditionsSummary: row.conditions_summary,
    disclosureId: disclosureId(row),
    acknowledgedAt: acknowledgedAt?.toISOString() ?? null,
  };
}

async function currentForRole(pool: Queryable, role: string, lock: boolean): Promise<CurrentDisclosureRow | null> {
  const config = await pool.query<Omit<CurrentDisclosureRow, 'conditions_summary' | 'endpoint_ciphertext'>>(
    `SELECT r.role, c.model_config_id, c.provider, c.api, c.access_mode, c.model,
            c.endpoint_credential_id, r.verification_status
     FROM model_role_configurations r
     JOIN model_configurations c ON c.model_config_id = r.model_config_id
     WHERE r.role = $1${lock ? ' FOR SHARE OF r, c' : ''}`,
    [role],
  );
  const selected = config.rows[0];
  if (!selected) return null;
  const conditions = selected.endpoint_credential_id
    ? await pool.query<{ conditions_summary: string | null; ciphertext: string }>(
        `SELECT conditions_summary, ciphertext FROM secret_credentials WHERE id = $1${lock ? ' FOR SHARE' : ''}`,
        [selected.endpoint_credential_id],
      )
    : null;
  return { ...selected, conditions_summary: conditions?.rows[0]?.conditions_summary ?? null, endpoint_ciphertext: conditions?.rows[0]?.ciphertext ?? null };
}

export async function listProviderDisclosures(pool: Pool, accountId: string): Promise<readonly ProviderDisclosureRecord[]> {
  const configs = await pool.query<DisclosureConfigRow>(
    `SELECT r.role, c.model_config_id, c.provider, c.api, c.access_mode, c.model,
            c.endpoint_credential_id, r.verification_status, endpoint.conditions_summary AS endpoint_conditions_summary,
            endpoint.ciphertext AS endpoint_ciphertext
     FROM model_role_configurations r
     JOIN model_configurations c ON c.model_config_id = r.model_config_id
     LEFT JOIN secret_credentials endpoint ON endpoint.id = c.endpoint_credential_id
     ORDER BY r.role`,
  );
  const acknowledgements = await pool.query<{ role: string; disclosure_id: string; acknowledged_at: Date }>(
    'SELECT role, disclosure_id, acknowledged_at FROM provider_disclosure_acknowledgements WHERE account_id = $1',
    [accountId],
  );
  const acknowledged = new Map(acknowledgements.rows.map((row) => [`${row.role}:${row.disclosure_id}`, row.acknowledged_at]));
  return configs.rows.map((config) => {
    const row: CurrentDisclosureRow = { ...config, conditions_summary: config.endpoint_conditions_summary };
    const id = disclosureId(row);
    return publicDisclosure(row, acknowledged.get(`${row.role}:${id}`) ?? null);
  });
}

export async function getCurrentProviderDisclosure(pool: Queryable, role: string, lock = false): Promise<ProviderDisclosureRecord | null> {
  const current = await currentForRole(pool, role, lock);
  if (!current) return null;
  return publicDisclosure(current, null);
}

export async function isProviderDisclosureAcknowledged(
  pool: Queryable,
  accountId: string,
  role: string,
  currentDisclosureId: string,
): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1 FROM provider_disclosure_acknowledgements
     WHERE account_id = $1 AND role = $2 AND disclosure_id = $3`,
    [accountId, role, currentDisclosureId],
  );
  return result.rowCount === 1;
}

export async function acknowledgeProviderDisclosure(
  pool: Pool,
  accountId: string,
  role: string,
  requestedDisclosureId: string,
  acknowledgedAt: Date,
): Promise<'accepted' | 'stale' | 'missing'> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await getCurrentProviderDisclosure(client, role, true);
    if (!current) {
      await client.query('ROLLBACK');
      return 'missing';
    }
    if (current.disclosureId !== requestedDisclosureId) {
      await client.query('ROLLBACK');
      return 'stale';
    }
    await client.query(
      `INSERT INTO provider_disclosure_acknowledgements (account_id, role, disclosure_id, acknowledged_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (account_id, role, disclosure_id) DO UPDATE SET acknowledged_at = EXCLUDED.acknowledged_at`,
      [accountId, role, current.disclosureId, acknowledgedAt],
    );
    await client.query('COMMIT');
    return 'accepted';
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
