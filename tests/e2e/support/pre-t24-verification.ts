import type { ServerResponse } from 'node:http';
import { expect } from '@playwright/test';
import { createDatabase } from '../../../packages/db/src/index';

/**
 * T24: the provisional text belongs to the technical check, which only a generator verification started before T24 still runs.
 * The verification, requeued after the provider's first busy answer, loses its scenario run (the pre-T24 form: an attempt, no run)
 * and is resumed now: the worker finishes it as the technical check it began.
 */
export async function resumeAsStartedBeforeT24(verificationId: string): Promise<void> {
  const { pool } = createDatabase(process.env.DATABASE_URL);
  try {
    await expect.poll(async () => (await pool.query<{ status: string; attempts: number }>(
      `SELECT status, (SELECT count(*)::int FROM provider_attempts WHERE verification_id = $1) AS attempts FROM model_verifications WHERE id = $1`,
      [verificationId],
    )).rows[0], { timeout: 15_000 }).toEqual({ status: 'queued', attempts: 1 });
    await pool.query('UPDATE provider_attempts SET verification_run_id = NULL WHERE verification_id = $1', [verificationId]);
    await pool.query('DELETE FROM model_verification_runs WHERE verification_id = $1', [verificationId]);
    await pool.query(`UPDATE model_verifications SET available_at = '2000-01-01T00:00:00Z', queued_at = NULL WHERE id = $1`, [verificationId]);
  } finally {
    await pool.end();
  }
}

/** The provider's first answer: busy, so that the verification is requeued before its pre-T24 form is set. */
export function busyAnswer(response: ServerResponse): void {
  response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '45' });
  response.end(JSON.stringify({ error: { message: 'Rate limit reached', type: 'rate_limit_error' } }));
}
