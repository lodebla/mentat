import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelConfigurationRequest } from '../packages/contract/src/index';
import { createDatabase, finishModelVerification, getCurrentProviderDisclosure, startModelVerification } from '../packages/db/src/index';
import { createImmutableModelConfiguration, MODEL_VERIFICATION_PROMPT_VERSION, REVIEWER_PROMPT_VERSION, T25_BASE_REVISIONS } from '../packages/llm/src/index';
import { MentatClient } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

// T25 at startup: a role whose configuration was saved under another revision of its prompts takes a new identity to verify again,
// keeping the acknowledged provider disclosures; a configuration saved before T25 keeps its state only while its role is at the first
// revision; a Reviewer last verified with another prompt version is to be verified again. And the R2 residue of T24/I17.
// Seams: API and CLI. Only what no seam can create is written in the tables: configurations saved before T25 (today's code gives every
// configuration a revision), a concluded Reviewer verification with a given prompt version and one queued again by a graceful stop
// (each a whole verification suite otherwise), as the persisted-configuration tests of T24 do.

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
let endpointCredentialId = '';
const outcome = { classification: 'suitable', failedScenarios: [], blockedReason: null };

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function request(role: ModelConfigurationRequest['role']): ModelConfigurationRequest {
  return { role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'm', endpointCredentialId, apiKeyCredentialId: null, parameters: {} };
}

// No model is ever called: the endpoint only has to exist.
beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: true, startWorker: false });
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 't25-rev@example.test', password: 'a-long-t25-password', birthYear: 1985 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], 'http://127.0.0.1:9/v1\n');
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
}, 180_000);
afterAll(async () => { await environment?.close(); });

describe('T25 revisions of prompts and rules on stored configurations', () => {
  it('asks a new verification of a changed role, keeps a pre-T25 state only at the first revision, and keeps acknowledgements', async () => {
    const solver = await client.configureModel(request('solver'));
    const disclosure = (await client.getProviderDisclosures()).find(({ role }) => role === 'solver')!;
    await client.acknowledgeProviderDisclosure({ role: 'solver', disclosureId: disclosure.disclosureId });

    const database = createDatabase(environment.databaseUrl);
    const at = environment.clock.now();
    // The artifact generator is the example of a role still at its first revision: the release below stands it in at that revision, since
    // the real one has moved on (artifact-generator-prompt-v3) and every role may.
    const legacy = Object.fromEntries((['artifact_generator', 'continuity_summary', 'reviewer'] as const).map((role) =>
      [role, createImmutableModelConfiguration(request(role), undefined, MODEL_VERIFICATION_PROMPT_VERSION).modelConfigId]));
    try {
      for (const [role, modelConfigId] of Object.entries(legacy)) {
        await database.pool.query(
          `INSERT INTO model_configurations (model_config_id, role, provider, api, access_mode, model, endpoint_credential_id, parameters, prompt_version, pi_ai_version, created_at)
           SELECT $1, $2, provider, api, access_mode, model, endpoint_credential_id, parameters, $3, pi_ai_version, $4 FROM model_configurations WHERE model_config_id = $5`,
          [modelConfigId, role, MODEL_VERIFICATION_PROMPT_VERSION, at, solver.modelConfigId],
        );
        await database.pool.query(
          `INSERT INTO model_role_configurations (role, model_config_id, verification_status, verification_outcome, updated_at) VALUES ($1, $2, 'verified', $3, $4)`,
          [role, modelConfigId, outcome, at],
        );
      }
      // The Reviewer passed its verification with today's prompt.
      await database.pool.query(
        `INSERT INTO model_verifications (id, work_id, cycle_id, role, model_config_id, status, approved_at, accepted_at, available_at, started_at, completed_at, updated_at, outcome, reviewer_prompt_version)
         VALUES ($1, $2, $3, 'reviewer', $4, 'passed', $5, $5, $5, $5, $5, $5, $6, $7)`,
        [randomUUID(), randomUUID(), randomUUID(), legacy.reviewer, at, outcome, REVIEWER_PROMPT_VERSION],
      );
    } finally {
      await database.pool.end();
    }

    // A release changes the prompts of the solver, of the summaries and of the Reviewer; the artifact generator stays at its first revision.
    await environment.restart({ promptRevisions: { solver: 'solver-t25-next', continuity_summary: 'continuity-t25-next', reviewer: 'reviewer-t25-next', artifact_generator: T25_BASE_REVISIONS.artifact_generator } });
    // The restarted web listens on a new port.
    cookie = '';
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.login({ identifier: 't25-rev@example.test', password: 'a-long-t25-password' });
    const active = Object.fromEntries((await client.listModelConfigurations()).map((entry) => [entry.role, entry]));
    // Changed: a new configuration, to verify again.
    expect(active.solver).toMatchObject({ verificationStatus: 'experimental', reverificationRequired: true });
    expect(active.solver!.modelConfigId).not.toBe(solver.modelConfigId);
    // Saved before T25, its role still at the first revision: new identity, same verification state.
    expect(active.artifact_generator).toMatchObject({ verificationStatus: 'verified' });
    expect(active.artifact_generator!.modelConfigId).not.toBe(legacy.artifact_generator);
    // Saved before T25, its role at a later revision: its prompts changed since its verification.
    expect(active.continuity_summary).toMatchObject({ verificationStatus: 'experimental' });
    expect(active.continuity_summary!.modelConfigId).not.toBe(legacy.continuity_summary);
    // The Reviewer keeps its configuration (I17) and is to be verified again: it was verified with another prompt.
    expect(active.reviewer).toMatchObject({ modelConfigId: legacy.reviewer, verificationStatus: 'experimental' });
    // Same provider, model and conditions: the acknowledgement follows the new configuration.
    const after = (await client.getProviderDisclosures()).find(({ role }) => role === 'solver')!;
    expect(after).toMatchObject({ modelConfigId: active.solver!.modelConfigId });
    expect(after.disclosureId).not.toBe(disclosure.disclosureId);
    expect(after.acknowledgedAt).not.toBeNull();
  }, 180_000);

  it('keeps the first prompt version of a Reviewer verification resumed under another one, and does not verify the role with it', async () => {
    const database = createDatabase(environment.databaseUrl);
    const at = environment.clock.now();
    const verificationId = randomUUID();
    try {
      const reviewer = 'e'.repeat(64);
      await database.pool.query(
        `INSERT INTO model_configurations (model_config_id, role, provider, api, access_mode, model, parameters, prompt_version, pi_ai_version, created_at)
         VALUES ($1, 'reviewer', 'openai-compatible', 'openai-completions', 'local', 'r', '{}', $2, '1', $3)`,
        [reviewer, MODEL_VERIFICATION_PROMPT_VERSION, at],
      );
      // A verification started by a worker with the old prompt and queued again by a graceful stop (T24 F4).
      await database.pool.query(
        `INSERT INTO model_verifications (id, work_id, cycle_id, role, model_config_id, status, approved_at, accepted_at, available_at, started_at, updated_at, reviewer_prompt_version)
         VALUES ($1, $2, $3, 'reviewer', $4, 'queued', $5, $5, $5, $5, $5, 'reviewer-prompt-old')`,
        [verificationId, randomUUID(), randomUUID(), reviewer, at],
      );
      expect(await startModelVerification(database.pool, verificationId, at, 'reviewer-prompt-new')).toBe(true);
      const stored = await database.pool.query<{ reviewer_prompt_version: string }>('SELECT reviewer_prompt_version FROM model_verifications WHERE id = $1', [verificationId]);
      expect(stored.rows[0]?.reviewer_prompt_version).toBe('reviewer-prompt-old');
      // The resumed suite passes: it classified the old prompt, so the Reviewer stays to be verified again under the current one.
      await database.pool.query(
        `INSERT INTO model_role_configurations (role, model_config_id, verification_status, verification_outcome, updated_at) VALUES ('reviewer', $1, 'experimental', NULL, $2)
         ON CONFLICT (role) DO UPDATE SET model_config_id = EXCLUDED.model_config_id, verification_status = 'experimental', verification_outcome = NULL`,
        [reviewer, at],
      );
      const role = async () => (await database.pool.query<{ verification_status: string }>("SELECT verification_status FROM model_role_configurations WHERE role = 'reviewer'")).rows[0]?.verification_status;
      await finishModelVerification(database.pool, { verificationId, role: 'reviewer', modelConfigId: reviewer, status: 'passed', outcome, now: at, reviewerPromptVersion: 'reviewer-prompt-new' });
      expect(await role()).toBe('experimental');
      // A verification carried out under the current prompt verifies it.
      const current = randomUUID();
      await database.pool.query(
        `INSERT INTO model_verifications (id, work_id, cycle_id, role, model_config_id, status, approved_at, accepted_at, available_at, updated_at)
         VALUES ($1, $2, $3, 'reviewer', $4, 'queued', $5, $5, $5, $5)`,
        [current, randomUUID(), randomUUID(), reviewer, at],
      );
      expect(await startModelVerification(database.pool, current, at, 'reviewer-prompt-new')).toBe(true);
      await finishModelVerification(database.pool, { verificationId: current, role: 'reviewer', modelConfigId: reviewer, status: 'passed', outcome, now: at, reviewerPromptVersion: 'reviewer-prompt-new' });
      expect(await role()).toBe('verified');
    } finally {
      await database.pool.end();
    }
  });

  // SUITE: a provider call keeps its role's disclosure (and so the role) locked FOR SHARE until it ends; a second worker started meanwhile
  // must not wait for it when no role is to adopt (E15: a worker started while an evaluation is in flight never became ready).
  it('starts a worker while another one holds a role for a provider call, when no revision is to adopt', async () => {
    await client.configureModel(request('exercise_generator'));
    const database = createDatabase(environment.databaseUrl);
    const holder = await database.pool.connect();
    try {
      await holder.query('BEGIN');
      expect(await getCurrentProviderDisclosure(holder, 'exercise_generator', true)).not.toBeNull();
      await environment.startWorker();
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await environment.killWorkers();
      await database.pool.end();
    }
  }, 180_000);
});
