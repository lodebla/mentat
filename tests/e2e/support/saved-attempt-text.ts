import { expect } from '@playwright/test';
import { createDatabase } from '../../../packages/db/src/index';

/**
 * The worker saves the text a request streams about once a second: a controlled provider breaks the request in flight only once
 * its text is saved, so that every attempt of the suite keeps it.
 */
export async function textSavedOnSendingAttempt(): Promise<void> {
  const { pool } = createDatabase(process.env.DATABASE_URL);
  try {
    await expect.poll(async () => (await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM provider_attempts WHERE status = 'sending' AND partial_text IS NOT NULL`,
    )).rows[0]!.n, { timeout: 15_000 }).toBeGreaterThan(0);
  } finally {
    await pool.end();
  }
}
