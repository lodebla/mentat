// I17: who reads the Reviewer calibration, and how a stored history reads (inserted by SQL as the product writes it): technical failures of
// every kind apart from the `fail` outcomes, erased cases, a result bound to an older prompt, the order of results concluded at the same
// instant, and no text of a case anywhere in the reading.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TesterReviewerCalibrationView } from '../packages/contract/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { REVIEWER_PROMPT_VERSION } from '../packages/llm/src/index';
import { MentatClient } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
let accountId = '';
let modelConfigId = '';

const url = () => `${environment.baseUrl}/api/tester/reviewer-calibration`;
const read = (sessionCookie: string) => fetch(url(), sessionCookie ? { headers: { cookie: sessionCookie } } : {});

/** A prepared case labeled by an expert, as `mentat reference-cases` stores it. */
async function referenceCase(marker: string, category: string, humanOutcome: 'pass' | 'partial' | 'fail'): Promise<{ caseId: string; labelId: string }> {
  const caseId = randomUUID();
  const labelId = randomUUID();
  await database.pool.query(
    `INSERT INTO reference_cases (id, source, prepared, admitted_at) VALUES ($1, 'prepared', $2, now())`,
    [caseId, { question: `Domanda ${marker}`, criteria: [{ id: 'c1', text: `Criterio ${marker}` }, { id: 'c2', text: 'Altro' }], referenceAnswer: `Riferimento ${marker}`, answer: `Risposta ${marker}`, category }],
  );
  await database.pool.query(
    `INSERT INTO reference_case_labels (id, case_id, labeler, category, validation, criteria, flags, human_outcome, validated, labeled_at)
     VALUES ($1, $2, 'esperta', $3, '{"question":true,"criteria":true,"referenceAnswer":true}', '[]', '[]', $4, true, now())`,
    [labelId, caseId, category, humanOutcome],
  );
  return { caseId, labelId };
}

async function verification(setId: string, caseCount: number, promptVersion: string): Promise<string> {
  const id = randomUUID();
  await database.pool.query(
    `INSERT INTO model_verifications (id, work_id, cycle_id, role, model_config_id, status, approved_at, accepted_at, available_at, started_at, completed_at, updated_at,
       reference_set_id, reference_case_count, reviewer_prompt_version, completion_seq)
     VALUES ($1, $2, $3, 'reviewer', $4, 'passed', $5, $5, $5, $5, $5, $5, $6, $7, $8, nextval('model_verifications_completion_seq'))`,
    [id, randomUUID(), randomUUID(), modelConfigId, environment.clock.now(), setId, caseCount, promptVersion],
  );
  return id;
}

describe('I17: Reviewer calibration, access and stored history', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, limits: { reviewerCalibrationMinimumCases: 2 } });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (cookie) headers.set('cookie', cookie);
      const response = await fetch(input, { ...init, headers });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
      return response;
    } });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i17-history@example.test', password: 'a-long-i17-history-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], 'http://127.0.0.1:9/v1\n');
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    modelConfigId = (await client.configureModel({ role: 'reviewer', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'reviewer', endpointCredentialId, apiKeyCredentialId: null, parameters: {} })).modelConfigId;
    accountId = (await client.listAccounts()).find(({ email }) => email === 'i17-history@example.test')!.accountId;
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  }, 60_000);

  it('is read only with the tester view enabled and on, and is never a launcher', async () => {
    expect((await read('')).status).toBe(401);
    expect((await read(cookie)).status).toBe(403);
    await client.updateAccount(accountId, { testerViewEnabled: true });
    expect((await read(cookie)).status).toBe(403);
    await client.setTesterView({ active: true });
    const response = await read(cookie);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      reviewerStatus: 'experimental', independentVerification: 'incomplete', rerunRequired: false, rerunReasons: [], results: [],
      current: { setId: null, setVersion: null, humanCasesByDomain: {}, promptVersion: REVIEWER_PROMPT_VERSION, modelConfigId, reviewerVersion: `${REVIEWER_PROMPT_VERSION}/${modelConfigId.slice(0, 12)}` },
      evaluability: { minimumCases: 2 },
    });
    expect([404, 405]).toContain((await fetch(url(), { method: 'POST', headers: { cookie } })).status);
  });

  it('separates every technical failure and the erased cases from the outcomes, binds each result to its versions and hides the cases', async () => {
    const cases = [
      await referenceCase('MARCA-A', 'concise_correct', 'pass'),
      await referenceCase('MARCA-B', 'fluent_wrong', 'fail'),
      await referenceCase('MARCA-C', 'paraphrase', 'pass'),
      await referenceCase('MARCA-D', 'manipulation', 'fail'),
      await referenceCase('MARCA-E', 'conceptual_error', 'partial'),
      await referenceCase('MARCA-F', 'pass_partial_boundary', 'partial'),
    ];
    await database.pool.query(`UPDATE reference_cases SET domain='programming' WHERE id=ANY($1::uuid[])`, [cases.slice(0, 2).map((row) => row.caseId)]);
    await database.pool.query(`UPDATE reference_cases SET domain='health' WHERE id=ANY($1::uuid[])`, [cases.slice(4).map((row) => row.caseId)]);
    const setId = randomUUID();
    await database.pool.query(`INSERT INTO reference_sets (id, version, composition, published_at) VALUES ($1, 1, '{}', now())`, [setId]);
    for (const { caseId, labelId } of cases) await database.pool.query('INSERT INTO reference_set_cases (set_id, case_id, label_id) VALUES ($1, $2, $3)', [setId, caseId, labelId]);
    const pending = await client.getTesterReviewerCalibration();
    expect(pending.results).toEqual([]);
    expect(pending.current.humanCasesByDomain).toEqual({ programming: 2, health: 2, unclassified: 2 });
    // Seven cases pinned: one was erased before its run (no trace left); the last one in the set was never run.
    const older = await verification(setId, 7, 'reviewer-prompt-v1');
    const result = (index: number, status: string, reviewer: string | null, reason: string | null = null) => database.pool.query(
      `INSERT INTO reviewer_reference_results (verification_id, case_id, category, human_outcome, reviewer_outcome, status, reason, completed_at)
       SELECT $1, c.id, l.category, l.human_outcome, $3, $4, $5, now() FROM reference_cases c JOIN reference_case_labels l ON l.case_id = c.id WHERE c.id = $2`,
      [older, cases[index]!.caseId, reviewer, status, reason],
    );
    await result(0, 'evaluated', 'pass');
    await result(1, 'evaluated', 'partial');
    await result(2, 'invalid_verdict', null);
    await result(3, 'unavailable', null, 'no_authorization');
    await result(4, 'unevaluable', null);
    // A later verification concluded at the same instant, under the current prompt: the order follows the completions.
    const newer = await verification(setId, 6, REVIEWER_PROMPT_VERSION);

    const view = await (await read(cookie)).json() as TesterReviewerCalibrationView;
    expect(view.results.map(({ verificationId }) => verificationId)).toEqual([newer, older]);
    expect(view).toMatchObject({ rerunRequired: false, current: { setId, setVersion: 1 } });
    expect(view.results[1]).toMatchObject({
      setId, setVersion: 1, modelConfigId, promptVersion: 'reviewer-prompt-v1', reviewerVersion: `reviewer-prompt-v1/${modelConfigId.slice(0, 12)}`,
      stale: true, staleReasons: ['prompt'],
      sample: {
        caseCount: 7, evaluableCases: 2, erasedCases: 1,
        composition: { concise_correct: 1, fluent_wrong: 1, paraphrase: 1, manipulation: 1, conceptual_error: 1, pass_partial_boundary: 1 },
        humanOutcomes: { pass: 2, partial: 2, fail: 2 }, reviewerOutcomes: { pass: 1, partial: 1, fail: 0 },
        technicalFailures: { unevaluable: 1, notRun: 1, unavailable: 1, invalidVerdict: 1 },
      },
    });
    // Two graded cases with two human outcomes: pass→pass and fail→partial.
    expect(view.results[1]!.evaluation).toEqual({ status: 'evaluable', qwk: expect.any(Number), meanLeniency: 0.25 });
    expect(view.results[0]).toMatchObject({ stale: false, staleReasons: [], sample: { caseCount: 6, evaluableCases: 0, technicalFailures: { notRun: 6 } }, evaluation: { status: 'not_evaluable', reason: 'too_few_cases' } });
    expect(JSON.stringify(view)).not.toMatch(/MARCA|Domanda|Risposta|Riferimento MARCA|Criterio/);
    expect(view.results[1]!.audit).toMatchObject({ inflated: 1, comparable: 0, changed: 0 });
    const ungraded = { cases: 0, inflated: 0, evaluation: { status: 'not_evaluable', reason: 'too_few_cases' } };
    expect(view.results[1]!.audit.groups).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'domain', key: 'programming', humanCases: 2, cases: 2, inflated: 1, evaluation: view.results[1]!.evaluation }),
      expect.objectContaining({ dimension: 'domain', key: 'health', humanCases: 2, ...ungraded }),
      expect.objectContaining({ dimension: 'domain', key: 'unclassified', humanCases: 2, ...ungraded }),
      expect.objectContaining({ dimension: 'category', key: 'pass_partial_boundary', humanCases: 1, ...ungraded }),
    ]));
    expect(view.results[0]!.audit.groups.find(({ key }) => key === 'programming')).toMatchObject({ humanCases: 2, ...ungraded });
    const same = await verification(setId, 6, 'reviewer-prompt-v1');
    await database.pool.query(`INSERT INTO reviewer_reference_results (verification_id,case_id,category,human_outcome,reviewer_outcome,status,completed_at)
      SELECT $1,case_id,category,human_outcome,human_outcome,'evaluated',now() FROM reviewer_reference_results WHERE verification_id=$2 AND status='evaluated'`, [same,older]);
    const replay = await (await read(cookie)).json() as TesterReviewerCalibrationView;
    expect(replay.results[0]!.audit).toMatchObject({ comparable: 2, changed: 1, inflated: 0 });
    expect(replay.results[1]!.audit).toMatchObject({ comparable: 0, changed: 0 });
    expect(replay.results[0]!.audit.groups.find(({ key }) => key === 'programming')).toMatchObject({ comparable: 2, changed: 1 });

    // At the next run only one grade is recorded. The following comparison may not skip over the missing case.
    const interrupted = await verification(setId, 6, 'reviewer-prompt-v1');
    await database.pool.query(`INSERT INTO reviewer_reference_results (verification_id,case_id,category,human_outcome,reviewer_outcome,status,completed_at)
      SELECT $1,case_id,category,human_outcome,'pass','evaluated',now() FROM reviewer_reference_results WHERE verification_id=$2 AND case_id=$3`, [interrupted, same, cases[1]!.caseId]);
    const last = await verification(setId, 6, 'reviewer-prompt-v1');
    await database.pool.query(`INSERT INTO reviewer_reference_results (verification_id,case_id,category,human_outcome,reviewer_outcome,status,completed_at)
      SELECT $1,case_id,category,human_outcome,'fail','evaluated',now() FROM reviewer_reference_results WHERE verification_id=$2`, [last, same]);
    const latest = (await client.getTesterReviewerCalibration()).results[0]!.audit;
    expect(latest).toMatchObject({ comparable: 1, changed: 1 });
    expect(latest.groups.find(({ key }) => key === 'programming')).toMatchObject({ comparable: 1, changed: 1, cases: 2 });
    expect(latest.groups.find(({ key }) => key === 'concise_correct')).toMatchObject({ comparable: 0, changed: 0 });
  });
});
