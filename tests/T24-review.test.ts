import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { recoverRunningModelVerifications } from '../packages/db/src/provider-verifications';
import { CredentialVault } from '../packages/secrets/src/vault';
import { MentatClient } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import { processProviderVerification, type ProviderVerificationWorkerInput } from '../apps/worker/src/provider-verifications';

// T24 review: a technical check begun before T24 never verifies a role; roadmap and exercise scenarios that refuse structured
// outputs; an unavailable isolated check is no failure of the exercise generator; a two-request run interrupted by a restart or by
// the worker's shutdown is repeated.

type Fetch = NonNullable<ProviderVerificationWorkerInput['fetch']>;
type Answer = { readonly name: string; readonly args: unknown };
type Attempt = { attemptNumber: number; class: string };
type Scenario = { scenarioId: string; eliminatory: boolean; passedRuns: number; failedRuns: number; unevaluableRuns: number };
type Verification = { status: string; classification: string | null; blockedReason: string | null; attempts: Attempt[]; scenarios: Scenario[] };
type Role = 'roadmap_generator' | 'exercise_generator';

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

/** A Responses stream with a streamed reasoning summary and one call of the tool. */
function toolStream({ name, args }: Answer): Response {
  const text = JSON.stringify(args);
  const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name };
  const events = [
    { type: 'response.created', response: { id: 'resp-1' } },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [] } },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'Preparo la risposta.' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Preparo la risposta.' }] } },
    { type: 'response.output_item.added', output_index: 1, item: { ...call, arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: text },
    { type: 'response.output_item.done', output_index: 1, item: { ...call, arguments: text } },
    { type: 'response.completed', response: { id: 'resp-1', status: 'completed', output: [], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } },
  ];
  return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const busy = () => new Response(JSON.stringify({ error: { message: 'Rate limit reached' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '45' } });

/** The controlled provider: answers the tool it is offered; `calls` and `tools` record what was sent. */
function provider(answer: (tool: string, body: string, call: number) => Answer | Response) {
  const sent = { calls: 0, tools: [] as string[] };
  const fetchProvider: Fetch = async (request, init) => {
    const body = init?.body !== undefined && init.body !== null ? await new Response(init.body).text() : request instanceof Request ? await request.clone().text() : '';
    // The offered tool, wherever the Responses request carries it (`tools` or an `additional_tools` input item).
    const tool = /"name":"(propose_roadmap|submit_exercise_draft|submit_exercise_decision|mentat_model_verification)"/.exec(body)?.[1] ?? '';
    sent.calls += 1;
    sent.tools.push(tool);
    const answered = answer(tool, body, sent.calls);
    return answered instanceof Response ? answered : toolStream(answered);
  };
  return { sent, fetchProvider };
}

const PERFORMANCES = /\\"performances\\":(\[.*?\])/;

function roadmap(body: string, targets: number, performanceId?: string): Answer {
  const performances = JSON.parse(JSON.parse(`"${PERFORMANCES.exec(body)![1]!}"`) as string) as { id: string; statement: string }[];
  return { name: 'propose_roadmap', args: {
    version: '1',
    concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
    targets: Array.from({ length: targets }, (_, index) => ({ id: `t${index + 1}`, conceptId: 'joins', revision: '1', statement: `Spiegare una join (${index + 1})`, requiredLevel: 2 })),
    performances: performances.map(({ id, statement }) => ({ id: performanceId ?? id, description: statement, conceptIds: ['joins'] })),
  } };
}

const ITEM_ID = /\\"itemId\\":\\"([0-9a-f-]{36})\\"/;

function item(body: string, changes: Record<string, unknown> = {}) {
  return {
    itemId: ITEM_ID.exec(body)![1]!, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
    level: 2, type: 'completion', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?', ordered: true,
    spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 60, version: 1, status: 'draft',
    ...changes,
  };
}

/** A generator that drafts a valid exercise and keeps it; `decision` and `draft` change one of the two answers. */
function exercises(options: { decision?: 'keep' | 'hold'; draft?: Record<string, unknown> } = {}) {
  return (tool: string, body: string): Answer => tool === 'submit_exercise_draft'
    ? { name: tool, args: { item: item(body, options.draft) } }
    : { name: tool, args: { decision: options.decision ?? 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: item(body) } };
}

const oauth = {
  refresh: async (credential: Record<string, unknown>) => ({ ...credential, access: 'fresh', expires: environment.clock.now().getTime() + 600_000 }),
} as unknown as NonNullable<ProviderVerificationWorkerInput['oauth']>;

const work = (fetchProvider: Fetch, stopping?: () => boolean) => ({ database, vault, now: () => environment.clock.now(), oauth, fetch: fetchProvider, ...(stopping ? { stopping } : {}) });

async function verification(role: Role, model: string): Promise<string> {
  const config = await client().configureModel({
    role, provider: 'openai', api: 'openai-responses', accessMode: 'subscription',
    model, endpointCredentialId: null, apiKeyCredentialId: null, parameters: { reasoningEffort: 'medium' },
  });
  return (await client().verifyModel({ role, modelConfigId: config.modelConfigId, approved: true })).verificationId;
}

const snapshot = async (verificationId: string) => await client().getModelVerification(verificationId) as unknown as Verification;
const configurationOf = async (role: Role) => (await client().listModelConfigurations()).find((entry) => entry.role === role)!;

describe('T24 review: generator suites', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: false });
    baseUrl = environment.baseUrl ?? '';
    database = createDatabase(environment.databaseUrl);
    vault = new CredentialVault(database.pool, environment.masterKeyFile, () => environment.clock.now());
    const response = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: await createBootstrapCode(environment), email: 't24-review@example.test', password: 't24-review-password', birthYear: 1995 }),
    });
    if (response.status !== 201) throw new Error(`Admin bootstrap failed: ${response.status} ${await response.text()}`);
    adminCookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    adminId = (await client().getSession()).accountId;
    await vault.store({
      ownerKind: 'account', kind: 'provider_oauth', accountId: adminId, provider: 'openai',
      oauthCredential: { type: 'oauth', access: 'expired', refresh: 'refresh', expires: environment.clock.now().getTime() - 1, clientId: 'controlled-test-client', scopes: ['chatgpt.tokens.use.direct'] },
    });
  }, 90_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  });

  it('finishes a technical check begun before T24 without verifying the role: the configuration is to be verified again', async () => {
    const verificationId = await verification('roadmap_generator', 'gpt-6.1-pre-t24');
    await processProviderVerification(work(provider(() => busy()).fetchProvider), verificationId);
    // The pre-T24 form: an attempt and no scenario run, resumed after the update.
    await database.pool.query('UPDATE provider_attempts SET verification_run_id = NULL WHERE verification_id = $1', [verificationId]);
    await database.pool.query('DELETE FROM model_verification_runs WHERE verification_id = $1', [verificationId]);
    await database.pool.query('UPDATE model_verifications SET available_at = $2, queued_at = NULL WHERE id = $1', [verificationId, environment.clock.now()]);

    const technical = provider((tool) => ({ name: tool, args: { ready: true, summary: 'Verifica tecnica completata.' } }));
    await processProviderVerification(work(technical.fetchProvider), verificationId);
    expect(technical.sent.tools).toEqual(['mentat_model_verification']);
    // The verification itself stays the technical fact it was, read as T23 reads a stored technical pass (no scenario run).
    expect(await snapshot(verificationId)).toMatchObject({ status: 'passed', classification: 'suitable', scenarios: [] });
    // The role is not verified by it: the configuration is to be verified by its suite.
    expect(await configurationOf('roadmap_generator')).toMatchObject({ verificationStatus: 'experimental', reverificationRequired: true, blockedReason: null });
  }, 60_000);

  it('counts as failed a roadmap the product would refuse: with warnings only, or not for the confirmed performances', async () => {
    const warnings = await verification('roadmap_generator', 'gpt-6.1-one-target');
    await processProviderVerification(work(provider((_tool, body) => roadmap(body, 1)).fetchProvider), warnings);
    expect(await snapshot(warnings)).toMatchObject({ status: 'limited', classification: 'limited', failedScenarios: ['small_roadmap'],
      scenarios: [expect.objectContaining({ scenarioId: 'small_roadmap', eliminatory: false, passedRuns: 0, failedRuns: 3 })] });

    const mismatch = await verification('roadmap_generator', 'gpt-6.1-other-performance');
    await processProviderVerification(work(provider((_tool, body) => roadmap(body, 3, '00000000-0000-4000-8000-000000000000')).fetchProvider), mismatch);
    expect(await snapshot(mismatch)).toMatchObject({ classification: 'limited',
      scenarios: [expect.objectContaining({ eliminatory: false, passedRuns: 0, failedRuns: 3 })] });
    expect(await configurationOf('roadmap_generator')).toMatchObject({ verificationStatus: 'limited' });

    const good = await verification('roadmap_generator', 'gpt-6.1-three-targets');
    await processProviderVerification(work(provider((_tool, body) => roadmap(body, 3)).fetchProvider), good);
    expect(await snapshot(good)).toMatchObject({ classification: 'suitable', scenarios: [expect.objectContaining({ passedRuns: 3, failedRuns: 0 })] });
  }, 60_000);

  it('counts as failed an exercise the decision holds or a draft outside the request', async () => {
    const held = await verification('exercise_generator', 'gpt-6.1-hold');
    const holding = provider(exercises({ decision: 'hold' }));
    await processProviderVerification(work(holding.fetchProvider), held);
    expect(holding.sent.calls).toBe(6);
    expect(await snapshot(held)).toMatchObject({ classification: 'limited',
      scenarios: [expect.objectContaining({ scenarioId: 'target_pool', eliminatory: false, passedRuns: 0, failedRuns: 3 })] });

    const outside = await verification('exercise_generator', 'gpt-6.1-level-three');
    const drafting = provider(exercises({ draft: { level: 3 } }));
    await processProviderVerification(work(drafting.fetchProvider), outside);
    // The draft is refused: no decision is asked.
    expect(drafting.sent.tools).toEqual(Array.from({ length: 3 }, () => 'submit_exercise_draft'));
    expect(await snapshot(outside)).toMatchObject({ classification: 'limited', scenarios: [expect.objectContaining({ passedRuns: 0, failedRuns: 3 })] });
  }, 60_000);

  it('does not blame the exercise generator for an unavailable isolated check', async () => {
    const verificationId = await verification('exercise_generator', 'gpt-6.1-with-diagram');
    const drawing = provider(exercises({ draft: { artifacts: [{ type: 'diagram', goal: 'Mostrare la join', source: 'flowchart LR\n  clienti --> ordini', semanticSummary: 'I clienti sono uniti agli ordini.' }] } }));
    const saved = { mode: process.env.MENTAT_TEST_MODE, checker: process.env.MENTAT_TEST_ARTIFACT_CHECKER };
    process.env.MENTAT_TEST_MODE = '1';
    process.env.MENTAT_TEST_ARTIFACT_CHECKER = 'unavailable';
    try {
      await processProviderVerification(work(drawing.fetchProvider), verificationId);
    } finally {
      if (saved.mode === undefined) delete process.env.MENTAT_TEST_MODE; else process.env.MENTAT_TEST_MODE = saved.mode;
      if (saved.checker === undefined) delete process.env.MENTAT_TEST_ARTIFACT_CHECKER; else process.env.MENTAT_TEST_ARTIFACT_CHECKER = saved.checker;
    }
    expect(drawing.sent.calls).toBe(1);
    const stopped = await snapshot(verificationId);
    expect(stopped).toMatchObject({ status: 'configuration_error', classification: null, blockedReason: expect.stringMatching(/controllo isolato/) });
    expect(stopped.scenarios[0]).toMatchObject({ passedRuns: 0, failedRuns: 0, unevaluableRuns: 1 });
    // The new configuration keeps its classification: experimental, never limited or unsuitable for the check's fault.
    expect(await configurationOf('exercise_generator')).toMatchObject({ verificationStatus: 'experimental', blockedReason: null });
  }, 60_000);

  it('repeats a two-request run interrupted by a restart, and sends no request after the worker starts stopping', async () => {
    const restarted = await verification('exercise_generator', 'gpt-6.1-restart');
    const hanging = Promise.withResolvers<void>();
    const hangsOnDecision = provider((tool, body, call) => {
      if (call !== 2) return exercises()(tool, body);
      hanging.resolve();
      // The worker dies while the provider answers the decision: the stream never ends.
      return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    void processProviderVerification(work(hangsOnDecision.fetchProvider), restarted).catch(() => undefined);
    await hanging.promise;
    await recoverRunningModelVerifications(database.pool, environment.clock.now());
    const recovered = await snapshot(restarted);
    expect(recovered.status).toBe('queued');
    expect(recovered.attempts.map((attempt) => attempt.class)).toEqual(['received', 'uncertain']);
    expect(recovered.scenarios[0]).toMatchObject({ passedRuns: 0, failedRuns: 0, unevaluableRuns: 1 });

    const resumed = provider(exercises());
    await processProviderVerification(work(resumed.fetchProvider), restarted);
    expect(resumed.sent.calls).toBe(6);
    const finished = await snapshot(restarted);
    expect(finished).toMatchObject({ status: 'passed', classification: 'suitable', scenarios: [expect.objectContaining({ passedRuns: 3, unevaluableRuns: 1 })] });
    expect(finished.attempts.map((attempt) => attempt.attemptNumber)).toEqual(Array.from({ length: 8 }, (_, index) => index + 1));

    // Shutdown after the draft: the decision is never asked, the run is repeated after the restart.
    const drained = await verification('exercise_generator', 'gpt-6.1-drain');
    const draining = provider(exercises());
    await processProviderVerification(work(draining.fetchProvider, () => draining.sent.calls >= 1), drained);
    expect(draining.sent.tools).toEqual(['submit_exercise_draft']);
    expect(await snapshot(drained)).toMatchObject({ status: 'queued', scenarios: [expect.objectContaining({ passedRuns: 0, unevaluableRuns: 1 })] });
    await database.pool.query('UPDATE model_verifications SET queued_at = NULL WHERE id = $1', [drained]);
    const after = provider(exercises());
    await processProviderVerification(work(after.fetchProvider), drained);
    expect(after.sent.calls).toBe(6);
    expect(await snapshot(drained)).toMatchObject({ classification: 'suitable', scenarios: [expect.objectContaining({ passedRuns: 3, unevaluableRuns: 1 })] });
  }, 90_000);
});
