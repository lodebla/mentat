import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { PROVIDER_SIMULATION_OUTCOMES, type ArmedProviderSimulations, type ProviderSimulationOutcome, type ProviderSimulationReceipt, type SimulateProviderOutcomeRequest } from '@mentat/contract';
import { ROLE_INVOCATION_LIMITS } from '@mentat/engine';

/**
 * I21: how many invocations a simulation replaces. One for the Tutor, whose turn repeats a fault once on its own exactly as with a real
 * fault (that repetition is real). A quota refusal stops any cycle at once: one. A fault or a silence of the Reviewer is repeated within
 * its cycle up to the role's limit, so a real persistent fault fails the cycle only when every invocation of it fails: the simulation
 * covers that one cycle.
 */
export function simulationInvocations(role: SimulateProviderOutcomeRequest['role'], outcome: ProviderSimulationOutcome): number {
  return role === 'reviewer' && outcome !== 'quota_exhausted' ? ROLE_INVOCATION_LIMITS.reviewer : 1;
}

export type ArmProviderSimulationOutcome =
  | { kind: 'accepted'; receipt: ProviderSimulationReceipt }
  /** Not a test account, or the tester view not enabled or not on. */
  | { kind: 'not_allowed' }
  | { kind: 'not_found' }
  | { kind: 'command_id_reused' };

interface SimulationRow { id: string; project_id: string; role: SimulateProviderOutcomeRequest['role']; outcome: ProviderSimulationOutcome; invocations: number; command_id: string; expires_at: Date }

const receiptOf = (row: SimulationRow): ProviderSimulationReceipt => ({
  status: 'accepted', commandId: row.command_id, simulationId: row.id, outcome: row.outcome,
  scope: { projectId: row.project_id, role: row.role, invocations: row.invocations }, expiresAt: row.expires_at.toISOString(),
});

/** An armed simulation is one still to be taken, not cancelled, not expired, of a test account whose tester view is enabled and on. */
const ARMED = `s.remaining > 0 AND s.cancelled_at IS NULL AND s.expires_at > $NOW
  AND EXISTS (SELECT 1 FROM accounts a WHERE a.id = s.account_id AND a.is_test AND a.tester_view_enabled AND a.tester_view_active AND a.deactivated_at IS NULL)`;

/**
 * Arms a simulation of a provider outcome for the next invocations of one role in one project of the account, for `ttlMs` at most. Only
 * the owner of a test account (the attribute fixed at creation), with the tester view enabled and on, may: the server checks it at every
 * command, whatever the interface shows. A new simulation for the same project and role replaces the armed one, so a residue never piles
 * up. Nothing of another project or account is touched. The same `commandId` returns the same receipt.
 */
export async function armProviderSimulation(pool: Pool, input: { accountId: string; request: SimulateProviderOutcomeRequest; now: Date; ttlMs: number }): Promise<ArmProviderSimulationOutcome> {
  const { accountId, request, now } = input;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const account = await client.query<{ is_test: boolean; tester_view_enabled: boolean; tester_view_active: boolean; deactivated_at: Date | null }>(
      'SELECT is_test, tester_view_enabled, tester_view_active, deactivated_at FROM accounts WHERE id = $1', [accountId]);
    const owner = account.rows[0];
    if (!owner?.is_test || !owner.tester_view_enabled || !owner.tester_view_active || owner.deactivated_at !== null) {
      await client.query('ROLLBACK');
      return { kind: 'not_allowed' };
    }
    const project = await client.query('SELECT 1 FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [request.projectId, accountId]);
    if (!project.rowCount) {
      await client.query('ROLLBACK');
      return { kind: 'not_found' };
    }
    const columns = 'id, project_id, role, outcome, invocations, command_id, expires_at';
    const earlier = await client.query<SimulationRow>(`SELECT ${columns} FROM provider_simulations WHERE account_id = $1 AND command_id = $2`, [accountId, request.commandId]);
    if (earlier.rows[0]) {
      await client.query('ROLLBACK');
      const row = earlier.rows[0];
      return row.project_id === request.projectId && row.role === request.role && row.outcome === request.outcome
        ? { kind: 'accepted', receipt: receiptOf(row) } : { kind: 'command_id_reused' };
    }
    await client.query(
      'UPDATE provider_simulations SET cancelled_at = $3 WHERE project_id = $1 AND role = $2 AND remaining > 0 AND cancelled_at IS NULL', [request.projectId, request.role, now]);
    const invocations = simulationInvocations(request.role, request.outcome);
    const inserted = await client.query<SimulationRow>(
      `INSERT INTO provider_simulations (id, account_id, project_id, command_id, role, outcome, invocations, remaining, armed_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9) RETURNING ${columns}`,
      [randomUUID(), accountId, request.projectId, request.commandId, request.role, request.outcome, invocations, now, new Date(now.getTime() + input.ttlMs)]);
    await client.query('COMMIT');
    return { kind: 'accepted', receipt: receiptOf(inserted.rows[0]!) };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Called once the invocation is recorded and before the provider is called: takes one invocation of the oldest simulation armed for the
 * role in the project, if any, and marks the invocation as simulated. Returns the outcome to produce instead of calling the provider. The
 * test account, its tester view enabled and on, and the expiry are checked again here: a simulation left behind never fires.
 */
export async function takeProviderSimulation(client: Pool | PoolClient, input: { projectId: string; role: SimulateProviderOutcomeRequest['role']; providerAttemptId: string; now: Date }): Promise<ProviderSimulationOutcome | null> {
  const taken = await client.query<{ outcome: ProviderSimulationOutcome }>(
    `WITH taken AS (
       UPDATE provider_simulations t SET remaining = t.remaining - 1, first_used_at = COALESCE(t.first_used_at, $4)
       WHERE t.id = (SELECT s.id FROM provider_simulations s WHERE s.project_id = $1 AND s.role = $2 AND ${ARMED.replaceAll('$NOW', '$4')}
                     ORDER BY s.armed_at, s.id LIMIT 1 FOR UPDATE OF s SKIP LOCKED)
       RETURNING t.id, t.outcome)
     UPDATE provider_attempts p SET simulation_id = taken.id FROM taken WHERE p.id = $3 RETURNING taken.outcome`,
    [input.projectId, input.role, input.providerAttemptId, input.now]);
  return taken.rows[0]?.outcome ?? null;
}

/** The simulations armed in a project of the account, for the QA surface («armata fino alle …»). */
export async function listArmedProviderSimulations(pool: Pool, input: { accountId: string; projectId: string; now: Date }): Promise<ArmedProviderSimulations> {
  const rows = await pool.query<{ id: string; role: 'tutor' | 'reviewer'; outcome: ProviderSimulationOutcome; remaining: number; expires_at: Date }>(
    `SELECT s.id, s.role, s.outcome, s.remaining, s.expires_at FROM provider_simulations s
     WHERE s.account_id = $1 AND s.project_id = $2 AND ${ARMED.replaceAll('$NOW', '$3')} ORDER BY s.armed_at, s.id`, [input.accountId, input.projectId, input.now]);
  return { armed: rows.rows.map((row) => ({ simulationId: row.id, role: row.role, outcome: row.outcome, remaining: row.remaining, expiresAt: row.expires_at.toISOString() })) };
}

/** Cancels the simulations still armed for the account: in one project, or in all of them (the tester view turned off). */
export async function cancelProviderSimulations(client: Pool | PoolClient, input: { accountId: string; projectId: string | null; now: Date }): Promise<number> {
  const cancelled = await client.query(
    `UPDATE provider_simulations SET cancelled_at = $3 WHERE account_id = $1 AND ($2::uuid IS NULL OR project_id = $2) AND remaining > 0 AND cancelled_at IS NULL`,
    [input.accountId, input.projectId, input.now]);
  return cancelled.rowCount ?? 0;
}

/** The instance diagnostics: the simulations that replaced at least one invocation, by outcome, apart from the real faults. */
export async function countProviderSimulations(pool: Pool): Promise<Record<ProviderSimulationOutcome, number>> {
  const rows = await pool.query<{ outcome: ProviderSimulationOutcome; count: number }>(
    'SELECT outcome, count(*)::int AS count FROM provider_simulations WHERE first_used_at IS NOT NULL GROUP BY outcome');
  const counts = Object.fromEntries(PROVIDER_SIMULATION_OUTCOMES.map((outcome) => [outcome, 0])) as Record<ProviderSimulationOutcome, number>;
  for (const row of rows.rows) counts[row.outcome] = row.count;
  return counts;
}
