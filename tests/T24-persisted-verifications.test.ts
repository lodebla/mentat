import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ModelConfigurationList } from '../packages/contract/src/index';
import { createDatabase } from '../packages/db/src/index';
import { createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

// Role classifications and verifications stored before T23 and T24 (single technical check, no runs, outcome `{ result, … }`):
// - T23: the Tutor, Reviewer and solver stay readable on every surface with the fields T23 added (migration 0050);
// - T24: generator and continuity classifications go back to experimental with migration 0077; their verifications stay readable
//   with the fields T23 and T24 added.
// Both tests write rows keyed by role into the same database: each starts from empty configuration tables.

let environment: TestEnvironment;

const legacyT23Outcome = (result: 'passed' | 'unsuitable') => ({
  result,
  streaming: 'passed',
  strictTools: result === 'passed' ? 'passed' : 'failed',
  parallelToolCallsDisabled: 'passed',
  textUtf8: 'passed',
  summary: 'stored before T23',
});

const legacyT24Outcome = {
  result: 'passed',
  streaming: 'passed',
  strictTools: 'passed',
  parallelToolCallsDisabled: 'passed',
  textUtf8: 'passed',
  summary: 'stored before T24',
};

beforeAll(async () => { environment = await createTestEnvironment({ startWeb: false, startWorker: false }); });
afterAll(async () => { await environment?.close(); });
// Provider attempts and the T23/I15 verification tables cascade from model_verifications.
afterEach(async () => {
  const database = createDatabase(environment.databaseUrl);
  try {
    await database.pool.query('DELETE FROM model_verifications; DELETE FROM model_role_configurations; DELETE FROM model_configurations');
  } finally {
    await database.pool.end();
  }
});

describe('T23 role verification on data stored before it', () => {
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
          [role, config, roleStatus, status ? legacyT23Outcome(status) : null, at],
        );
        if (!status) continue;
        const id = randomUUID();
        const work = randomUUID();
        const cycle = randomUUID();
        verifications[role] = id;
        await database.pool.query(
          `INSERT INTO model_verifications (id, work_id, cycle_id, role, model_config_id, status, approved_at, accepted_at, available_at, started_at, completed_at, outcome, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $7, $7, $7, $8, $7)`,
          [id, work, cycle, role, config, status, at, legacyT23Outcome(status)],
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

describe('T24 generator verification on data stored before it', () => {
  it('asks again for the verification of generators verified by the technical check, keeping suite classifications', async () => {
    const database = createDatabase(environment.databaseUrl);
    const at = environment.clock.now();
    const roles = [
      ['roadmap_generator', 'verified', legacyT24Outcome],
      ['exercise_generator', 'verified', null],
      ['artifact_generator', 'verified', { classification: 'suitable', failedScenarios: [], blockedReason: null }],
      ['continuity_summary', 'verified', legacyT24Outcome],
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
          [continuityVerification, work, cycle, role, config, at, legacyT24Outcome],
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
