import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelConfigurationList } from '../packages/contract/src/index';
import { createDatabase } from '../packages/db/src/index';
import { createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

// Verifications and role classifications stored before T23 (single technical check, no runs, outcome `{ result, … }`) stay
// readable on every surface with the fields T23 added.

let environment: TestEnvironment;

const legacyOutcome = (result: 'passed' | 'unsuitable') => ({
  result,
  streaming: 'passed',
  strictTools: result === 'passed' ? 'passed' : 'failed',
  parallelToolCallsDisabled: 'passed',
  textUtf8: 'passed',
  summary: 'stored before T23',
});

describe('T23 role verification on data stored before it', () => {
  beforeAll(async () => { environment = await createTestEnvironment({ startWeb: false, startWorker: false }); });
  afterAll(async () => { await environment?.close(); });

  it('lists old classifications and shows old verifications with a derived classification and no scenarios', async () => {
    const database = createDatabase(environment.databaseUrl);
    const at = environment.clock.now();
    const verifications: Record<string, string> = {};
    try {
      for (const [role, status, roleStatus] of [['tutor', 'passed', 'verified'], ['reviewer', 'unsuitable', 'unsuitable'], ['solver', null, 'experimental'], ['artifact_generator', 'passed', 'verified']] as const) {
        const config = { tutor: 'a', reviewer: 'b', solver: 'c', artifact_generator: 'd' }[role].repeat(64);
        await database.pool.query(
          `INSERT INTO model_configurations (model_config_id, role, provider, api, access_mode, model, parameters, prompt_version, pi_ai_version, created_at)
           VALUES ($1, $2, 'openai-compatible', 'openai-completions', 'local', 'old-model', '{}', 'provider-verification-v1', '1', $3)`,
          [config, role, at],
        );
        await database.pool.query(
          `INSERT INTO model_role_configurations (role, model_config_id, verification_status, verification_outcome, updated_at) VALUES ($1, $2, $3, $4, $5)`,
          [role, config, roleStatus, status ? legacyOutcome(status) : null, at],
        );
        if (!status) continue;
        const id = randomUUID();
        const work = randomUUID();
        const cycle = randomUUID();
        verifications[role] = id;
        await database.pool.query(
          `INSERT INTO model_verifications (id, work_id, cycle_id, role, model_config_id, status, approved_at, accepted_at, available_at, started_at, completed_at, outcome, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $7, $7, $7, $8, $7)`,
          [id, work, cycle, role, config, status, at, legacyOutcome(status)],
        );
        await database.pool.query(
          `INSERT INTO provider_attempts (id, verification_id, work_id, cycle_id, model_config_id, role, attempt_number, status, started_at, completed_at, raw_output, cost_provenance, request_capabilities)
           VALUES ($1, $2, $3, $4, $5, $6, 1, 'received', $7, $7, '{"content":[]}', 'unknown', '{"strictTools":true,"parallelToolCallsDisabled":true}')`,
          [randomUUID(), id, work, cycle, config, role, at],
        );
      }
      // FIXT23: what migration 0050 does to the rows an instance had before T23 (here inserted after the migrations ran).
      await database.pool.query(await readFile(new URL('../packages/db/migrations/0050_FIXT23_reverify_suite_roles.sql', import.meta.url), 'utf8'));
    } finally {
      await database.pool.end();
    }

    const list = JSON.parse(await environment.runCli(['models', 'list'])) as ModelConfigurationList;
    const byRole = Object.fromEntries(list.map((entry) => [entry.role, entry]));
    // A Tutor verified by the single technical check never ran its suite: experimental again, same configuration, usable.
    expect(byRole.tutor).toMatchObject({ modelConfigId: 'a'.repeat(64), verificationStatus: 'experimental', reverificationRequired: true, warning: expect.any(String), blockedReason: null, failedScenarios: [] });
    expect(byRole.artifact_generator).toMatchObject({ verificationStatus: 'verified', reverificationRequired: false, warning: null });
    expect(byRole.reviewer).toMatchObject({ verificationStatus: 'unsuitable', blockedReason: expect.stringMatching(/Reviewer non è adatto/) });
    expect(byRole.solver).toMatchObject({ verificationStatus: 'experimental', reverificationRequired: true, warning: expect.any(String) });

    const tutor = JSON.parse(await environment.runCli(['models', 'status', '--id', verifications.tutor!])) as unknown;
    expect(tutor).toMatchObject({ status: 'passed', classification: 'suitable', blockedReason: null, failedScenarios: [], scenarios: [], outcome: { result: 'passed' } });
    const reviewer = JSON.parse(await environment.runCli(['models', 'status', '--id', verifications.reviewer!])) as unknown;
    expect(reviewer).toMatchObject({ status: 'unsuitable', classification: 'unsuitable', blockedReason: expect.stringMatching(/non è adatto/), scenarios: [] });
  });
});
