import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { getModelVerification, listProviderAttempts } from '../packages/db/src/provider-verifications';
import { CredentialVault } from '../packages/secrets/src/vault';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelConfigurationRequest } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import { processProviderVerification, type ProviderVerificationWorkerInput } from '../apps/worker/src/provider-verifications';
import { processExerciseEvaluation } from '../apps/worker/src/exercise-evaluations';
import { disconnectPersonalChatGPTCredential } from '../apps/web/src/lib/chatgpt-oauth';

let environment: TestEnvironment;
let database: DatabaseConnection;
let baseUrl = '';
let adminCookie = '';
let firstAdminId = '';
let secondAdminId = '';
let vault: CredentialVault;

function adminClient(): MentatClient {
  return new MentatClient({
    baseUrl,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      if (adminCookie) headers.set('cookie', adminCookie);
      return fetch(input, { ...init, headers });
    },
  });
}

function expiredCredential(owner: string, now: number): Readonly<Record<string, unknown>> {
  return {
    type: 'oauth',
    access: `expired-${owner}-access`,
    refresh: `refresh-${owner}`,
    expires: now - 1,
    clientId: 'controlled-test-client',
    scopes: ['chatgpt.tokens.use.direct'],
  };
}

describe('requester-owned ChatGPT OAuth at the worker provider boundary', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: false });
    baseUrl = environment.baseUrl ?? '';
    if (!baseUrl) throw new Error('The web server did not start.');
    database = createDatabase(environment.databaseUrl);
    vault = new CredentialVault(database.pool, environment.masterKeyFile, () => environment.clock.now());

    const bootstrap = await createBootstrapCode(environment);
    const response = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: bootstrap, email: 'oauth-first-admin@example.test', password: 'oauth-first-admin-password', birthYear: 1995 }),
    });
    if (response.status !== 201) throw new Error(`Admin bootstrap failed: ${response.status} ${await response.text()}`);
    adminCookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    firstAdminId = (await adminClient().getSession()).accountId;

    const second = await adminClient().createAccount({
      email: 'oauth-second-admin@example.test',
      password: 'oauth-second-admin-password',
      birthYear: 1995,
    });
    secondAdminId = second.accountId;

    const now = environment.clock.now().getTime();
    await vault.store({ ownerKind: 'account', kind: 'provider_oauth', accountId: firstAdminId, provider: 'openai', oauthCredential: expiredCredential('first', now) });
    await vault.store({ ownerKind: 'account', kind: 'provider_oauth', accountId: secondAdminId, provider: 'openai', oauthCredential: expiredCredential('second', now) });
  }, 90_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  }, 30_000);

  it('records a subscription estimate as equivalent consumption rather than a charge', async () => {
    const client = adminClient();
    const config = await client.configureModel({
      role: 'continuity_summary', provider: 'openai', api: 'openai-responses', accessMode: 'subscription',
      model: 'gpt-4o', endpointCredentialId: null, apiKeyCredentialId: null, parameters: {},
    });
    const receipt = await client.verifyModel({ role: 'continuity_summary', modelConfigId: config.modelConfigId, approved: true });
    const events = [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg-1', role: 'assistant', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'Ready.' },
      { type: 'response.completed', response: { id: 'resp-1', status: 'completed', output: [], usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 } } },
    ];
    const fetchProvider: NonNullable<ProviderVerificationWorkerInput['fetch']> = async () => new Response(
      `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
    const oauth = {
      refresh: async (credential: Record<string, unknown>) => ({ ...credential, access: 'fresh-first', expires: environment.clock.now().getTime() + 60_000 }),
    } as unknown as NonNullable<ProviderVerificationWorkerInput['oauth']>;
    try {
      await processProviderVerification({ database, vault, now: () => environment.clock.now(), oauth, fetch: fetchProvider }, receipt.verificationId);
      const snapshot = await client.getModelVerification(receipt.verificationId);
      expect(snapshot.attempts[0]).toMatchObject({
        usage: { input: 1000, output: 100 },
        catalogEstimateUsd: 0.0035,
        providerReportedUsd: null,
        cost: { usd: 0.0035, provenance: 'subscription_equivalent' },
      });
      const aggregate = JSON.parse(await environment.runCli(['measurements', 'costs'])) as Record<string, unknown>;
      expect(aggregate).toMatchObject({ spentUsd: 0, subscriptionEquivalentUsd: 0.0035 });
    } finally {
      await vault.store({ ownerKind: 'account', kind: 'provider_oauth', accountId: firstAdminId, provider: 'openai', oauthCredential: expiredCredential('first', environment.clock.now().getTime()) });
    }
  }, 30_000);

  it('isolates API and CLI requesters and serializes concurrent refreshes per account', async () => {
    const client = adminClient();
    const configurations: ModelConfigurationRequest[] = [
      'reviewer',
      'tutor',
      'solver',
      'exercise_generator',
      'roadmap_generator',
      'artifact_generator',
      'continuity_summary',
    ].map((role) => ({
      role: role as ModelConfigurationRequest['role'],
      provider: 'openai',
      api: 'openai-responses',
      accessMode: 'subscription',
      model: 'gpt-6.1-sol',
      endpointCredentialId: null,
      apiKeyCredentialId: null,
      parameters: { reasoningEffort: 'medium' },
    }));
    const configured = await Promise.all(configurations.map((configuration) => client.configureModel(configuration)));
    const reviewer = configured.find((entry) => entry.role === 'reviewer');
    if (!reviewer) throw new Error('The reviewer configuration was not created.');

    await expect(client.getPersonalProviderStatus()).resolves.toMatchObject({
      state: 'unknown',
      observedAt: null,
      retryAt: null,
    });
    const apiReceipt = await client.verifyModel({ role: 'reviewer', modelConfigId: reviewer.modelConfigId, approved: true });
    const apiVerification = await getModelVerification(database.pool, apiReceipt.verificationId);
    expect(apiVerification?.requestedByAccountId).toBe(firstAdminId);

    const refreshes: string[] = [];
    const authorizations: string[] = [];
    const secondRefreshStarted = Promise.withResolvers<void>();
    const releaseSecondRefresh = Promise.withResolvers<void>();
    const oauth = {
      refresh: async (credential: Record<string, unknown>) => {
        const owner = String(credential.refresh).slice('refresh-'.length);
        refreshes.push(owner);
        if (owner === 'second') {
          secondRefreshStarted.resolve();
          await releaseSecondRefresh.promise;
        }
        return {
          ...credential,
          access: `fresh-${owner}`,
          refresh: `rotated-${owner}`,
          expires: environment.clock.now().getTime() + 60_000,
        };
      },
    } as unknown as NonNullable<ProviderVerificationWorkerInput['oauth']>;
    const fetchProvider: NonNullable<ProviderVerificationWorkerInput['fetch']> = async (request, init) => {
      const outbound = new Request(request, init);
      authorizations.push(outbound.headers.get('authorization') ?? '');
      return new Response(JSON.stringify({ error: { message: 'invalid_api_key', code: 'invalid_api_key' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    };
    const workerInput = { database, vault, now: () => environment.clock.now(), oauth, fetch: fetchProvider };

    await processProviderVerification(workerInput, apiReceipt.verificationId);
    expect(refreshes).toEqual(['first']);
    const apiAttempts = await listProviderAttempts(database.pool, apiReceipt.verificationId);
    expect(authorizations, JSON.stringify({
      verification: await getModelVerification(database.pool, apiReceipt.verificationId),
      attempts: apiAttempts,
    })).not.toHaveLength(0);
    expect(authorizations.every((authorization) => authorization === 'Bearer fresh-first')).toBe(true);
    await expect(client.getPersonalProviderStatus()).resolves.toMatchObject({
      state: 'reconnect_required',
      retryAt: null,
    });
    await environment.startWorker();
    const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL status', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    const readyDeadline = Date.now() + 30_000;
    while ((await client.getProject(project.projectId)).status !== 'ready' && Date.now() < readyDeadline) await delay(100);
    await environment.killWorkers();
    await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: randomUUID(), statement: 'Query' }] });
    await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const run = await database.pool.query<{ work_id: string; cycle_id: string }>('SELECT work_id, cycle_id FROM roadmap_generation_runs WHERE project_id = $1', [project.projectId]);
    const roadmapModel = configured.find((entry) => entry.role === 'roadmap_generator')!;
    await database.pool.query(`INSERT INTO provider_attempts (id, roadmap_generation_work_id, work_id, cycle_id, model_config_id, role, attempt_number, status, attempt_class, unavailability, started_at, completed_at)
      VALUES ($1, $2, $2, $3, $4, 'roadmap_generator', 1, 'configuration_error', 'configuration_error', 'quota_exhausted', $5, $6)`,
    [randomUUID(), run.rows[0]!.work_id, run.rows[0]!.cycle_id, roadmapModel.modelConfigId, environment.clock.now(), new Date(environment.clock.now().getTime() + 1000)]);
    await expect(client.getPersonalProviderStatus()).resolves.toMatchObject({ state: 'quota_exhausted' });
    const secondLogin = await fetch(`${baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: 'oauth-second-admin@example.test', password: 'oauth-second-admin-password' }) });
    const secondCookie = secondLogin.headers.get('set-cookie')!.split(';', 1)[0]!;
    const secondStatus = await fetch(`${baseUrl}/api/account/provider-status`, { headers: { cookie: secondCookie } });
    expect(await secondStatus.json()).toMatchObject({ state: 'unknown' });

    await database.pool.query('UPDATE accounts SET is_admin = false WHERE id = $1', [firstAdminId]);
    await database.pool.query('UPDATE accounts SET is_admin = true WHERE id = $1', [secondAdminId]);
    const cliReceipts = JSON.parse(await environment.runCli(['models', 'verify'])) as Array<{ verificationId: string }>;
    expect(cliReceipts).toHaveLength(7);
    const cliVerifications = await Promise.all(cliReceipts.map((receipt) => getModelVerification(database.pool, receipt.verificationId)));
    expect(cliVerifications.every((verification) => verification?.requestedByAccountId === secondAdminId)).toBe(true);

    const firstSecondAccountRequest = authorizations.length;
    const concurrentProcessing = Promise.all(
      cliReceipts.map((receipt) => processProviderVerification(workerInput, receipt.verificationId)),
    );
    await secondRefreshStarted.promise;
    releaseSecondRefresh.resolve();
    await concurrentProcessing;
    expect(refreshes).toEqual(['first', 'second']);
    const secondAccountAuthorizations = authorizations.slice(firstSecondAccountRequest);
    expect(secondAccountAuthorizations.length).toBeGreaterThan(0);
    expect(secondAccountAuthorizations.every((authorization) => authorization === 'Bearer fresh-second')).toBe(true);
  }, 60_000);
  it('does not reuse a disconnected personal token after the reviewer is busy', async () => {
    await database.pool.query('UPDATE accounts SET is_admin = false WHERE id = $1', [secondAdminId]);
    await database.pool.query('UPDATE accounts SET is_admin = true WHERE id = $1', [firstAdminId]);
    const client = adminClient();
    const stored = await vault.store({
      ownerKind: 'account', kind: 'provider_oauth', accountId: firstAdminId, provider: 'openai',
      oauthCredential: { ...expiredCredential('first', environment.clock.now().getTime()), expires: environment.clock.now().getTime() + 60_000 },
    });
    await client.configureModel({
      role: 'reviewer', provider: 'openai', api: 'openai-responses', accessMode: 'subscription',
      model: 'gpt-6.1-sol', endpointCredentialId: null, apiKeyCredentialId: null,
      parameters: { reasoningEffort: 'medium' },
    });
    const disclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'reviewer');
    if (!disclosure) throw new Error('Missing reviewer disclosure.');
    await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    await environment.startWorker();
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Disconnect during reviewer retry',
      goal: { expectedKnowledge: 'Understand retry.', expectedCapabilities: 'Disconnect safely.' },
    });
    // The independently running worker completes project creation asynchronously.
    for (let i = 0; i < 150; i += 1) {
      if ((await client.getProject(project.projectId)).status === 'ready') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect((await client.getProject(project.projectId)).status).toBe('ready');
    await environment.killWorkers();
    const exerciseId = randomUUID();
    const item = {
      itemId: 'oauth-review', knowledgeTarget: 'oauth', targetRevision: 1, memoryMeasurement: 'none',
      difficultyBand: 'intermediate', level: 2, type: 'open_short', prompt: 'Why?',
      estimatedDurationSeconds: 90, referenceAnswer: 'Because.', evaluation: { criteria: [{ id: 'c1', text: 'Explains why' }] },
      version: 1, status: 'validated',
    };
    await database.pool.query(
      `INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, shown_at, target_statement)
       VALUES ($1, $2, $3, $4::jsonb, 'oauth', 1, now(), 'Explain OAuth')`,
      [exerciseId, firstAdminId, project.projectId, JSON.stringify(item)],
    );
    const submitted = await client.submitExerciseAnswer(project.projectId, {
      commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: 'Because.' } },
    });
    const workId = submitted.refs.workId;
    if (!workId) throw new Error('The evaluation receipt did not include its work ID.');
    await client.closeExerciseDifficulty(project.projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    const firstRequest = Promise.withResolvers<void>();
    let calls = 0;
    const running = processExerciseEvaluation({
      database, vault, boss: {} as never, now: () => environment.clock.now(),
      fetch: async () => {
        calls += 1;
        firstRequest.resolve();
        return new Response(JSON.stringify({ error: { message: 'Rate limit reached' } }), {
          status: 429, headers: { 'content-type': 'application/json', 'retry-after': '2' },
        });
      },
    }, workId);
    await firstRequest.promise;
    const disconnected = await disconnectPersonalChatGPTCredential(firstAdminId, stored.credentialId, vault, async () => false);
    expect(disconnected).toMatchObject({ revoked: false });
    await running;
    expect(calls).toBe(1);
    expect(await client.getExercise(project.projectId, exerciseId)).toMatchObject({ phase: 'error' });
  }, 90_000);
});
