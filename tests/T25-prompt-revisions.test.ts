import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelConfigurationRequest } from '../packages/contract/src/index';
import {
  acknowledgeProviderDisclosure,
  adoptPromptRevisions,
  createDatabase,
  getCurrentProviderDisclosure,
  isProviderDisclosureAcknowledged,
  listActiveModelConfigurations,
  startModelVerification,
} from '../packages/db/src/index';
import { createImmutableModelConfiguration, identityPromptVersion, MODEL_VERIFICATION_PROMPT_VERSION } from '../packages/llm/src/index';
import { MentatClient } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

// T25 at startup: a role whose configuration was saved under another revision of its prompts takes a new identity to verify again,
// keeping the acknowledged provider disclosures; a configuration saved before T25 keeps its state. And the R2 residue of T24/I17.

let environment: TestEnvironment;
const outcome = { classification: 'suitable', failedScenarios: [], blockedReason: null };

// The web process only creates the account whose acknowledgement is carried over; it starts before any configuration exists.
beforeAll(async () => { environment = await createTestEnvironment({ startWeb: true, startWorker: false }); }, 180_000);
afterAll(async () => { await environment?.close(); });

describe('T25 revisions of prompts and rules on stored configurations', () => {
  it('gives a changed role a new configuration to verify, keeps the state of one saved before T25, and keeps acknowledgements', async () => {
    const email = 't25-rev@example.test';
    await new MentatClient({ baseUrl: environment.baseUrl! }).bootstrap({ code: await createBootstrapCode(environment), email, password: 'a-long-t25-password', birthYear: 1985 });
    const database = createDatabase(environment.databaseUrl);
    const at = environment.clock.now();
    const accountId = (await database.pool.query<{ id: string }>('SELECT id FROM accounts WHERE email = $1', [email])).rows[0]!.id;
    const request = (role: ModelConfigurationRequest['role']) => ({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'm',
      endpointCredentialId: null, apiKeyCredentialId: null, parameters: {} }) as unknown as ModelConfigurationRequest;
    const revisions: Record<string, string> = { continuity_summary: 'continuity-t25-next' };
    const revisionOf = (role: string) => revisions[role] ?? identityPromptVersion(role as ModelConfigurationRequest['role']);
    try {
      const saved = [
        createImmutableModelConfiguration(request('continuity_summary')),
        createImmutableModelConfiguration(request('roadmap_generator'), undefined, MODEL_VERIFICATION_PROMPT_VERSION),
        createImmutableModelConfiguration(request('reviewer')),
      ];
      for (const configuration of saved) {
        await database.pool.query(
          `INSERT INTO model_configurations (model_config_id, role, provider, api, access_mode, model, parameters, prompt_version, pi_ai_version, created_at)
           VALUES ($1, $2, 'openai-compatible', 'openai-completions', 'local', 'm', '{}', $3, $4, $5)`,
          [configuration.modelConfigId, configuration.role, configuration.promptVersion, configuration.piAiVersion, at],
        );
        await database.pool.query(
          `INSERT INTO model_role_configurations (role, model_config_id, verification_status, verification_outcome, updated_at) VALUES ($1, $2, 'verified', $3, $4)`,
          [configuration.role, configuration.modelConfigId, outcome, at],
        );
      }
      const before = (await getCurrentProviderDisclosure(database.pool, 'continuity_summary'))!;
      expect(await acknowledgeProviderDisclosure(database.pool, accountId, 'continuity_summary', before.disclosureId, at)).toBe('accepted');

      const derive = (configuration: { role: string }) => createImmutableModelConfiguration(request(configuration.role as ModelConfigurationRequest['role']), undefined, revisionOf(configuration.role));
      const input = { revisionOf, derive, legacyPromptVersion: MODEL_VERIFICATION_PROMPT_VERSION, now: at };
      expect([...await adoptPromptRevisions(database.pool, input)].sort()).toEqual(['continuity_summary', 'roadmap_generator']);
      const active = Object.fromEntries((await listActiveModelConfigurations(database.pool)).map((entry) => [entry.role, entry]));
      expect(active.continuity_summary).toMatchObject({ promptVersion: 'continuity-t25-next', verificationStatus: 'experimental', verificationOutcome: null });
      expect(active.continuity_summary!.modelConfigId).not.toBe(saved[0]!.modelConfigId);
      // Saved before T25: new identity under the current revision, same verification state.
      expect(active.roadmap_generator).toMatchObject({ promptVersion: identityPromptVersion('roadmap_generator'), verificationStatus: 'verified', verificationOutcome: outcome });
      // The Reviewer keeps its configuration: its prompt version lives on its verifications (I17).
      expect(active.reviewer).toMatchObject({ modelConfigId: saved[2]!.modelConfigId, verificationStatus: 'verified' });
      // Same provider, model and conditions: the acknowledgement follows the new configuration.
      const after = (await getCurrentProviderDisclosure(database.pool, 'continuity_summary'))!;
      expect(after.disclosureId).not.toBe(before.disclosureId);
      expect(await isProviderDisclosureAcknowledged(database.pool, accountId, 'continuity_summary', after.disclosureId)).toBe(true);
      // Web and worker both run it at startup: the second finds nothing to do.
      expect(await adoptPromptRevisions(database.pool, input)).toEqual([]);
    } finally {
      await database.pool.end();
    }
  });

  it('keeps the first prompt version of a Reviewer verification resumed under another one', async () => {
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
    } finally {
      await database.pool.end();
    }
  });
});
