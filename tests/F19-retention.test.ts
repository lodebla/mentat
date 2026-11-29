import { randomUUID } from 'node:crypto';
import { createDatabase } from '../packages/db/src/index';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;

describe('technical retention', () => {
  beforeAll(async () => { environment = await createTestEnvironment({ startWeb: false, startWorker: false }); });
  afterAll(async () => { await environment?.close(); });

  it('reports an aggregate retention application without individual content', async () => {
    const output = await environment.runCli(['retention', 'apply']);
    expect(JSON.parse(output)).toEqual({ expiredAttempts: 0 });
  });

  it('expires technical content at the boundary only after its work closes and retains measurements', async () => {
    const database = createDatabase(environment.databaseUrl);
    const config = 'a'.repeat(64);
    const old = new Date(environment.clock.now().getTime() - 90 * 86_400_000);
    const recent = new Date(old.getTime() + 1);
    const closed = randomUUID();
    const active = randomUUID();
    try {
      await database.pool.query(
        `INSERT INTO model_configurations (model_config_id, role, provider, api, access_mode, model, parameters, prompt_version, pi_ai_version, created_at)
         VALUES ($1, 'reviewer', 'openai-compatible', 'openai-completions', 'local', 'test', '{}', '1', '1', $2)`,
        [config, old],
      );
      for (const [id, status, role] of [[closed, 'passed', 'reviewer'], [active, 'running', 'tutor']]) {
        const work = randomUUID();
        const cycle = randomUUID();
        await database.pool.query(
          `INSERT INTO model_verifications (id, work_id, cycle_id, role, model_config_id, status, approved_at, accepted_at, available_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $7, $7)`,
          [id, work, cycle, role, config, status, old],
        );
        for (const [number, date] of [[1, old], [2, recent]] as const) {
          await database.pool.query(
            `INSERT INTO provider_attempts (id, verification_id, work_id, cycle_id, model_config_id, role, attempt_number, status, started_at, completed_at, raw_output, partial_text, token_usage, cost_usd, cost_provenance, catalog_estimate_usd, provider_reported_usd)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'received', $8, $8, '{"secret":"raw"}', 'draft', '{"input":12}', 0.5, 'provider_reported', 0.4, 0.5)`,
            [randomUUID(), id, work, cycle, config, role, number, date],
          );
        }
      }
      expect(JSON.parse(await environment.runCli(['retention', 'apply']))).toEqual({ expiredAttempts: 1 });
      const rows = await database.pool.query(
        `SELECT verification_id, attempt_number, raw_output, partial_text, token_usage, cost_usd, catalog_estimate_usd, provider_reported_usd
         FROM provider_attempts ORDER BY verification_id, attempt_number`,
      );
      const expired = rows.rows.find((row) => row.verification_id === closed && row.attempt_number === 1);
      expect(expired).toMatchObject({ raw_output: null, partial_text: null, token_usage: { input: 12 }, cost_usd: '0.5', catalog_estimate_usd: '0.4', provider_reported_usd: '0.5' });
      expect(rows.rows.filter((row) => row.raw_output !== null)).toHaveLength(3);
      expect(JSON.parse(await environment.runCli(['retention', 'apply']))).toEqual({ expiredAttempts: 0 });
      await database.pool.query(`UPDATE model_verifications SET status = 'passed' WHERE id = $1`, [active]);
      expect(JSON.parse(await environment.runCli(['retention', 'apply']))).toEqual({ expiredAttempts: 1 });
      await database.pool.query(
        `UPDATE provider_attempts SET completed_at = $2 WHERE verification_id = $1 AND attempt_number = 2`,
        [closed, old],
      );
      await environment.startWorker();
      expect(JSON.parse(await environment.runCli(['retention', 'apply']))).toEqual({ expiredAttempts: 0 });
      const afterStartup = await database.pool.query(
        'SELECT raw_output FROM provider_attempts WHERE verification_id = $1 AND attempt_number = 2', [closed],
      );
      expect(afterStartup.rows[0]?.raw_output).toBeNull();
    } finally {
      await database.pool.end();
    }
  });
});
