import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { recoverRunningModelVerifications } from '../packages/db/src/provider-verifications';
import { CredentialVault } from '../packages/secrets/src/vault';
import { MentatClient } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import { processProviderVerification, type ProviderVerificationWorkerInput } from '../apps/worker/src/provider-verifications';

// The role suites (Tutor, Reviewer, solver) on a busy provider and across a worker restart: the interrupted or refused
// execution is unevaluable and repeated, attempt numbers go on, the suite ends with a classification.

type Fetch = NonNullable<ProviderVerificationWorkerInput['fetch']>;
type Attempt = { attemptNumber: number; class: string; unavailability?: string | null };
type Scenario = { scenarioId: string; passedRuns: number; failedRuns: number; unevaluableRuns: number };

let environment: TestEnvironment;
let database: DatabaseConnection;
let vault: CredentialVault;
let baseUrl = '';
let adminCookie = '';
let adminId = '';

function client(): MentatClient {
  return new MentatClient({
    baseUrl,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      if (adminCookie) headers.set('cookie', adminCookie);
      return fetch(input, { ...init, headers });
    },
  });
}

const solverStream: Fetch = async () => {
  const args = JSON.stringify({ answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
  const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'submit_solver_feedback' };
  const events = [
    { type: 'response.created', response: { id: 'resp-1' } },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [] } },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'Confronto le join.' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Confronto le join.' }] } },
    { type: 'response.output_item.added', output_index: 1, item: { ...call, arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: args },
    { type: 'response.output_item.done', output_index: 1, item: { ...call, arguments: args } },
    { type: 'response.completed', response: { id: 'resp-1', status: 'completed', output: [], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } },
  ];
  return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

const oauth = {
  refresh: async (credential: Record<string, unknown>) => ({ ...credential, access: 'fresh', expires: environment.clock.now().getTime() + 600_000 }),
} as unknown as NonNullable<ProviderVerificationWorkerInput['oauth']>;

async function solverVerification(reasoningEffort: 'medium' | 'high'): Promise<string> {
  const config = await client().configureModel({
    role: 'solver', provider: 'openai', api: 'openai-responses', accessMode: 'subscription',
    model: 'gpt-6.1-sol', endpointCredentialId: null, apiKeyCredentialId: null, parameters: { reasoningEffort },
  });
  return (await client().verifyModel({ role: 'solver', modelConfigId: config.modelConfigId, approved: true })).verificationId;
}

async function storeCredential(): Promise<void> {
  await vault.store({
    ownerKind: 'account', kind: 'provider_oauth', accountId: adminId, provider: 'openai',
    oauthCredential: { type: 'oauth', access: 'expired', refresh: 'refresh', expires: environment.clock.now().getTime() - 1, clientId: 'controlled-test-client', scopes: ['chatgpt.tokens.use.direct'] },
  });
}

const work = (fetch: Fetch) => ({ database, vault, now: () => environment.clock.now(), oauth, fetch });

describe('role suites on a busy provider and across a restart', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: false });
    baseUrl = environment.baseUrl ?? '';
    database = createDatabase(environment.databaseUrl);
    vault = new CredentialVault(database.pool, environment.masterKeyFile, () => environment.clock.now());
    const response = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: await createBootstrapCode(environment), email: 'suite-admin@example.test', password: 'suite-admin-password', birthYear: 1995 }),
    });
    if (response.status !== 201) throw new Error(`Admin bootstrap failed: ${response.status} ${await response.text()}`);
    adminCookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    adminId = (await client().getSession()).accountId;
  }, 90_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  });

  it('requeues a busy provider with its Retry-After and repeats the refused execution as unevaluable', async () => {
    await storeCredential();
    const verificationId = await solverVerification('medium');
    let calls = 0;
    const busyFirst: Fetch = async (request, init) => {
      calls += 1;
      if (calls === 1) return new Response(JSON.stringify({ error: { message: 'Rate limit reached' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '45' } });
      return solverStream(request, init);
    };
    await processProviderVerification(work(busyFirst), verificationId);
    expect(calls).toBe(1);
    const queued = await client().getModelVerification(verificationId) as unknown as { status: string; attempts: Attempt[]; scenarios: Scenario[] };
    expect(queued.status).toBe('queued');
    expect(queued.attempts).toEqual([expect.objectContaining({ attemptNumber: 1, class: 'rejected', unavailability: 'provider_busy' })]);
    expect(queued.scenarios[0]).toMatchObject({ passedRuns: 0, failedRuns: 0, unevaluableRuns: 1 });
    const stored = await database.pool.query<{ available_at: Date }>('SELECT available_at FROM model_verifications WHERE id = $1', [verificationId]);
    expect(stored.rows[0]!.available_at.getTime() - environment.clock.now().getTime()).toBeGreaterThanOrEqual(45_000);

    // Too early: nothing is sent.
    await processProviderVerification(work(busyFirst), verificationId);
    expect(calls).toBe(1);

    await database.pool.query('UPDATE model_verifications SET available_at = $2, queued_at = NULL WHERE id = $1', [verificationId, environment.clock.now()]);
    await processProviderVerification(work(busyFirst), verificationId);
    const finished = await client().getModelVerification(verificationId) as unknown as { status: string; classification: string; attempts: Attempt[]; scenarios: Scenario[] };
    expect(finished).toMatchObject({ status: 'limited', classification: 'limited' });
    expect(finished.attempts.map((attempt) => attempt.attemptNumber)).toEqual(Array.from({ length: 16 }, (_, index) => index + 1));
    expect(finished.scenarios[0]).toMatchObject({ unevaluableRuns: 1 });
    expect(finished.scenarios.every((scenario) => scenario.passedRuns + scenario.failedRuns === 3)).toBe(true);
  }, 60_000);

  it('resumes a suite interrupted by a worker restart with a new run in place of the interrupted one', async () => {
    await storeCredential();
    const verificationId = await solverVerification('high');
    let calls = 0;
    const second = Promise.withResolvers<void>();
    const hangsOnSecond: Fetch = async (request, init) => {
      calls += 1;
      if (calls !== 2) return solverStream(request, init);
      second.resolve();
      // The worker dies while the provider is still answering: the stream never ends.
      return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    void processProviderVerification(work(hangsOnSecond), verificationId).catch(() => undefined);
    await second.promise;

    // What the worker does at start-up after a crash.
    await recoverRunningModelVerifications(database.pool, environment.clock.now());
    const recovered = await client().getModelVerification(verificationId) as unknown as { status: string; attempts: Attempt[]; scenarios: Scenario[] };
    expect(recovered.status).toBe('queued');
    expect(recovered.attempts.map((attempt) => attempt.class)).toEqual(['received', 'uncertain']);
    expect(recovered.scenarios[0]).toMatchObject({ unevaluableRuns: 1 });
    expect(recovered.scenarios[0]!.passedRuns + recovered.scenarios[0]!.failedRuns).toBe(1);

    let resumedCalls = 0;
    await processProviderVerification(work(async (request, init) => {
      resumedCalls += 1;
      return solverStream(request, init);
    }), verificationId);
    const finished = await client().getModelVerification(verificationId) as unknown as { status: string; attempts: Attempt[]; scenarios: Scenario[] };
    expect(finished.status).toBe('limited');
    expect(resumedCalls).toBe(14);
    expect(finished.attempts.map((attempt) => attempt.attemptNumber)).toEqual(Array.from({ length: 16 }, (_, index) => index + 1));
    expect(finished.scenarios[0]).toMatchObject({ unevaluableRuns: 1 });
    expect(finished.scenarios.every((scenario) => scenario.passedRuns + scenario.failedRuns === 3)).toBe(true);
  }, 60_000);
});
