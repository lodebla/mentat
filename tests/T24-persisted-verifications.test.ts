import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelConfigurationList } from '../packages/contract/src/index';
import { createDatabase } from '../packages/db/src/index';
import { createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

// Generator and continuity classifications stored before T24 (single technical check, outcome `{ result, … }`) go back to
// experimental with migration 0077; their verifications stay readable with the fields T23 and T24 added.

let environment: TestEnvironment;

const legacyOutcome = {
  result: 'passed',
  streaming: 'passed',
  strictTools: 'passed',
  parallelToolCallsDisabled: 'passed',
  textUtf8: 'passed',
  summary: 'stored before T24',
};

describe('T24 generator verification on data stored before it', () => {
  beforeAll(async () => { environment = await createTestEnvironment({ startWeb: false, startWorker: false }); });
  afterAll(async () => { await environment?.close(); });

  it('asks again for the verification of generators verified by the technical check, keeping suite classifications', async () => {
    const database = createDatabase(environment.databaseUrl);
    const at = environment.clock.now();
    const roles = [
      ['roadmap_generator', 'verified', legacyOutcome],
      ['exercise_generator', 'verified', null],
      ['artifact_generator', 'verified', { classification: 'suitable', failedScenarios: [], blockedReason: null }],
      ['continuity_summary', 'verified', legacyOutcome],
      ['tutor', 'verified', { classification: 'suitable', failedScenarios: [], blockedReason: null }],
    ] as const;
    let continuityVerification = '';
    try {
      for (const [index, [role, status, outcome]] of roles.entries()) {
        const config = String(index).repeat(64);
        await database.pool.query(
          `INSERT INTO model_configurations (model_config_id, role, provider, api, access_mode, model, parameters, prompt_version, pi_ai_version, created_at)
           VALUES ($1, $2, 'openai-compatible', 'openai-completions', 'local', 'old-model', '{}', 'provider-verification-v1', '1', $3)`,
          [config, role, at],
        );
        await database.pool.query(
          `INSERT INTO model_role_configurations (role, model_config_id, verification_status, verification_outcome, updated_at) VALUES ($1, $2, $3, $4, $5)`,
          [role, config, status, outcome, at],
        );
        if (role !== 'continuity_summary') continue;
        continuityVerification = randomUUID();
        const work = randomUUID();
        const cycle = randomUUID();
        await database.pool.query(
          `INSERT INTO model_verifications (id, work_id, cycle_id, role, model_config_id, status, approved_at, accepted_at, available_at, started_at, completed_at, outcome, updated_at)
           VALUES ($1, $2, $3, $4, $5, 'passed', $6, $6, $6, $6, $6, $7, $6)`,
          [continuityVerification, work, cycle, role, config, at, legacyOutcome],
        );
        await database.pool.query(
          `INSERT INTO provider_attempts (id, verification_id, work_id, cycle_id, model_config_id, role, attempt_number, status, started_at, completed_at, raw_output, cost_provenance, request_capabilities)
           VALUES ($1, $2, $3, $4, $5, $6, 1, 'received', $7, $7, '{"content":[]}', 'unknown', '{"strictTools":true,"parallelToolCallsDisabled":true}')`,
          [randomUUID(), continuityVerification, work, cycle, config, role, at],
        );
      }
      // What migration 0077 does to the rows an instance had before T24 (here inserted after the migrations ran).
      await database.pool.query(await readFile(new URL('../packages/db/migrations/0077_T24_reverify_generator_roles.sql', import.meta.url), 'utf8'));
    } finally {
      await database.pool.end();
    }

    const list = JSON.parse(await environment.runCli(['models', 'list'])) as ModelConfigurationList;
    const byRole = Object.fromEntries(list.map((entry) => [entry.role, entry]));
    for (const role of ['roadmap_generator', 'exercise_generator', 'continuity_summary'] as const) {
      expect(byRole[role]).toMatchObject({ verificationStatus: 'experimental', reverificationRequired: true, warning: expect.any(String), blockedReason: null });
    }
    // Same configuration, still usable: only the classification is asked again.
    expect(byRole.roadmap_generator).toMatchObject({ modelConfigId: '0'.repeat(64) });
    expect(byRole.artifact_generator).toMatchObject({ verificationStatus: 'verified', reverificationRequired: false });
    expect(byRole.tutor).toMatchObject({ verificationStatus: 'verified', reverificationRequired: false });

    const continuity = JSON.parse(await environment.runCli(['models', 'status', '--id', continuityVerification])) as unknown;
    expect(continuity).toMatchObject({ status: 'passed', classification: 'suitable', blockedReason: null, scenarios: [], outcome: { result: 'passed', strictTools: 'passed' } });
  });
});
