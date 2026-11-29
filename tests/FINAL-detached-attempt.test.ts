// FINAL (revisione, voce Spec 13): un tentativo staccato (azzeramento di un progetto di prova, I23) resta senza proprietario e senza
// contenuti dal primo stacco, qualunque cosa scriva chi lo stacca: il trigger lo impone già sul passaggio NULL → istante.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let database: DatabaseConnection;

beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: false, startWorker: false });
  database = createDatabase(environment.databaseUrl);
}, 120_000);

afterAll(async () => {
  await database?.pool.end();
  await environment?.close();
});

it('empties an attempt at its first detachment, even when the writer only sets detached_at', async () => {
  const at = environment.clock.now();
  const config = 'b'.repeat(64);
  const verification = randomUUID();
  const attempt = randomUUID();
  const work = randomUUID();
  const cycle = randomUUID();
  await database.pool.query(
    `INSERT INTO model_configurations (model_config_id, role, provider, api, access_mode, model, parameters, prompt_version, pi_ai_version, created_at)
     VALUES ($1, 'reviewer', 'openai-compatible', 'openai-completions', 'local', 'test', '{}', '1', '1', $2)`,
    [config, at],
  );
  await database.pool.query(
    `INSERT INTO model_verifications (id, work_id, cycle_id, role, model_config_id, status, approved_at, accepted_at, available_at, updated_at)
     VALUES ($1, $2, $3, 'reviewer', $4, 'passed', $5, $5, $5, $5)`,
    [verification, work, cycle, config, at],
  );
  await database.pool.query(
    `INSERT INTO provider_attempts (id, verification_id, work_id, cycle_id, model_config_id, role, attempt_number, status, started_at, completed_at, raw_output, partial_text, token_usage, cost_usd, cost_provenance, catalog_estimate_usd, provider_reported_usd)
     VALUES ($1, $2, $3, $4, $5, 'reviewer', 1, 'received', $6, $6, '{"secret":"raw"}', 'draft', '{"input":12}', 0.5, 'provider_reported', 0.4, 0.5)`,
    [attempt, verification, work, cycle, config, at],
  );

  await database.pool.query('UPDATE provider_attempts SET detached_at = $2 WHERE id = $1', [attempt, at]);
  const detached = await database.pool.query('SELECT verification_id, work_id, cycle_id, raw_output, partial_text, token_usage, cost_usd, detached_at FROM provider_attempts WHERE id = $1', [attempt]);
  expect(detached.rows[0]).toEqual({ verification_id: null, work_id: null, cycle_id: null, raw_output: null, partial_text: null, token_usage: { input: 12 }, cost_usd: '0.5', detached_at: at });

  // A later update cannot give it back an owner, contents or another instant.
  await database.pool.query("UPDATE provider_attempts SET verification_id = $2, raw_output = '{\"late\":true}', detached_at = NULL WHERE id = $1", [attempt, verification]);
  const later = await database.pool.query('SELECT verification_id, raw_output, detached_at FROM provider_attempts WHERE id = $1', [attempt]);
  expect(later.rows[0]).toEqual({ verification_id: null, raw_output: null, detached_at: at });
});
