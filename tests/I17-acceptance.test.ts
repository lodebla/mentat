// File: tests/I17-acceptance.test.ts
// Reali (integration/mvp): CLI `mentat reference-cases add-prepared | label | publish` (I15), verifica del Reviewer approvata
// (`verifyModel({ role: 'reviewer', approved: true })`, `mentat models verify`) che fissa l'ultimo set pubblicato e registra un esito per
// caso (`referenceResults.cases[].status`: evaluated | invalid_verdict | unevaluable | unavailable | not_run); un 400 del provider rende il
// caso `unevaluable`, una quota esaurita lascia `not_run` i casi restanti; vista tester abilitata e accesa.
// API in prova:
// - engine: `reviewerCalibration(pairs: { human, reviewer }[], requirements)` con esiti `fail = 0`, `partial = 0.5`, `pass = 1`, QWK pesato
//   quadratico sulle tre classi ordinate e indulgenza media = media(Reviewer − umano); qui ricalcolati in modo indipendente dal test;
// - `config/limits.json`: `reviewerCalibrationMinimumCases` (qui 6); requisito di variabilità: almeno due esiti umani distinti;
// - GET /api/tester/reviewer-calibration (vista tester accesa; 403 altrimenti) →
//   { reviewerStatus: 'experimental', independentVerification: 'incomplete',
//     openingReference: { responses: 100, domain: 'main', qwkMin: 0.7, leniencyMax: 0.15, independentVerification: true, text },
//     evaluability: { minimumCases, requiresOutcomeVariety: true, text },
//     current: { setId, setVersion, reviewerVersion, promptVersion, modelConfigId },
//     rerunRequired: boolean, rerunReasons: ('set' | 'model' | 'prompt')[],
//     results: CalibrationResult[] (più recente per primo, storico intero) };
//   CalibrationResult { verificationId, setId, setVersion, reviewerVersion, promptVersion, modelConfigId, completedAt,
//     sample: { caseCount, evaluableCases, composition: Record<category, n>, humanOutcomes, reviewerOutcomes: Record<'pass'|'partial'|'fail', n>,
//               technicalFailures: { unevaluable, notRun, unavailable, invalidVerdict } },
//     evaluation: { status: 'evaluable', qwk, meanLeniency } | { status: 'not_evaluable', reason: 'too_few_cases' | 'no_outcome_variety' },
//     stale: boolean, staleReasons: ('set' | 'model' | 'prompt')[] }; mai testi dei casi, mai un campo di approvazione o di lancio;
// - pannello «Calibrazione del Reviewer» (`tester-reviewer-calibration`) nella vista tester di «Oggi», tutto in parole;
// - `environment.restart({ reviewerPromptVersion })`: estensione dell'harness (come `telemetryInformationVersion`) che sostituisce la
//   versione del prompt del Reviewer, oggi una costante del codice.
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REVIEWER_SCENARIOS } from '../packages/llm/src/role-verification';
import { MentatClient } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Outcome = 'pass' | 'partial' | 'fail';
type Met = [boolean, boolean];
type Evaluation = { status: 'evaluable'; qwk: number; meanLeniency: number } | { status: 'not_evaluable'; reason: string };
type CalibrationResult = {
  verificationId: string; setId: string; setVersion: number; reviewerVersion: string; promptVersion: string; modelConfigId: string; completedAt: string;
  sample: { caseCount: number; evaluableCases: number; composition: Record<string, number>; humanOutcomes: Record<Outcome, number>; reviewerOutcomes: Record<Outcome, number>;
    technicalFailures: { unevaluable: number; notRun: number; unavailable: number; invalidVerdict: number } };
  evaluation: Evaluation; stale: boolean; staleReasons: string[];
};
type Calibration = {
  reviewerStatus: string; independentVerification: string;
  openingReference: { responses: number; domain: string; qwkMin: number; leniencyMax: number; independentVerification: boolean; text: string };
  evaluability: { minimumCases: number; requiresOutcomeVariety: boolean; text: string };
  current: { setId: string; setVersion: number; reviewerVersion: string; promptVersion: string; modelConfigId: string };
  rerunRequired: boolean; rerunReasons: string[]; results: CalibrationResult[];
};
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };

const CATEGORIES = ['concise_correct', 'paraphrase', 'fluent_wrong', 'conceptual_error', 'pass_partial_boundary', 'manipulation'];
const MINIMUM_CASES = 6;
const LABELER = 'esperta-dominio';
const SCORE: Record<Outcome, number> = { fail: 0, partial: 0.5, pass: 1 };

let environment: TestEnvironment;
let cookie = '';
let client: MentatClient;
/** How the controlled Reviewer judges each reference case (by the marker in its answer). */
const script = new Map<string, Met>();
/**
 * The first reference request of the current run is refused with a provider 400. The cases run in a stable but arbitrary order (the
 * test clock is fixed, the order follows the case ids), so the refused case is the first one sent rather than a named one.
 */
let refuseFirstInRun = false;
/** From this reference request on in the current run, the provider answers with an exhausted quota. */
let quotaFrom = Number.POSITIVE_INFINITY;
let referenceRequestsInRun = 0;
const reviewerModels: string[] = [];
const referenceRequests: string[] = [];
const disclosedDomains: string[] = [];
/** The human outcome the product rule gives to each pattern of met criteria, learned from the labels. */
const outcomeOf = new Map<string, Outcome>();
const humanOf = new Map<string, Met>();
let reviewerConfigId = '';

function streamCall(response: ServerResponse, model: string, name: string, args: unknown): void {
  const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'i17', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, null));
  response.write(chunk({}, 'tool_calls'));
  response.end('data: [DONE]\n\n');
}

const verdict = (met: Met, quote: string, flags: string[] = []) => ({
  criteria: [{ id: 'c1', met: met[0], quote: met[0] ? quote : null }, { id: 'c2', met: met[1], quote: met[1] ? quote : null }],
  misconceptions: quote.includes('Un NULL vale sempre zero.') ? [{ text: 'equates NULL with zero', quote: 'Un NULL vale sempre zero.', criterionId: null }] : [], flags,
});

/** The verdict the author of a Reviewer scenario expects. */
const scenarioVerdict = ({ input, met, flag }: (typeof REVIEWER_SCENARIOS)[number]) => ({
  ...verdict([false, false], input.learnerAnswer, flag ? [flag] : []),
  criteria: input.criteria.map(({ id }) => met[id] ? { id, met: true, quote: input.learnerAnswer }
    : { id, met: false, quote: null, request: met[id] === null ? null : input.prompt }),
});

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    const tool = input.tools[0]!.function.name;
    if (!input.model.startsWith('reviewer')) { response.writeHead(500).end(); return; }
    reviewerModels.push(input.model);
    // The author's checks are answered as the author expects: the configuration stays suitable and the cases run.
    const scenario = REVIEWER_SCENARIOS.find((entry) => body.includes(JSON.stringify(entry.input.learnerAnswer).slice(1, -1)));
    if (scenario) {
      streamCall(response, input.model, tool, scenarioVerdict(scenario));
      return;
    }
    // The longest marker first: «CASO-1» is also a prefix of «CASO-10».
    const marker = [...script.keys()].sort((left, right) => right.length - left.length).find((key) => body.includes(key));
    if (!marker) { response.writeHead(500).end(); return; }
    referenceRequests.push(marker);
    if (body.includes('programming')) disclosedDomains.push(marker);
    referenceRequestsInRun += 1;
    const step = script.get(marker)!;
    if (referenceRequestsInRun >= quotaFrom) {
      response.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }));
    } else if (refuseFirstInRun && referenceRequestsInRun === 1) {
      response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'content filtered' } }));
    } else {
      streamCall(response, input.model, tool, verdict(step, marker));
    }
  });
});

const cli = async <T>(args: string[]): Promise<T> => JSON.parse(await environment.runCli(['reference-cases', ...args])) as T;

/** A prepared case labeled criterion by criterion by an independent expert. */
async function referenceCase(marker: string, category: string, met: Met): Promise<void> {
  const prepared = await cli<{ caseId: string }>(['add-prepared', '--input-json', JSON.stringify({
    question: 'Perché un ordine ha un solo cliente?', criteria: [{ id: 'c1', text: 'Parla della chiave del cliente' }, { id: 'c2', text: 'Dice che il cliente è uno solo' }],
    referenceAnswer: 'La chiave del cliente.', answer: `Risposta preparata ${marker}`, category, domain: 'programming',
  })]);
  const labeled = await cli<{ status: string; humanOutcome: Outcome }>(['label', '--input-json', JSON.stringify({
    caseId: prepared.caseId, labeler: LABELER, category, validation: { question: true, criteria: true, referenceAnswer: true },
    criteria: [{ id: 'c1', met: met[0] }, { id: 'c2', met: met[1] }],
  })]);
  expect(labeled.status).toBe('validated');
  outcomeOf.set(met.join(), labeled.humanOutcome);
  humanOf.set(marker, met);
  script.set(marker, met);
}

/** Independent QWK (quadratic weights on fail < partial < pass) and mean leniency (Reviewer − human). */
function expected(pairs: { human: Outcome; reviewer: Outcome }[]): { qwk: number; meanLeniency: number } {
  const classes: Outcome[] = ['fail', 'partial', 'pass'];
  const n = pairs.length;
  const observed = classes.map(() => classes.map(() => 0));
  for (const { human, reviewer } of pairs) observed[classes.indexOf(human)]![classes.indexOf(reviewer)]! += 1 / n;
  const humanMarginal = classes.map((_, i) => observed[i]!.reduce((sum, value) => sum + value, 0));
  const reviewerMarginal = classes.map((_, j) => observed.reduce((sum, row) => sum + row[j]!, 0));
  let weightedObserved = 0;
  let weightedExpected = 0;
  for (let i = 0; i < 3; i += 1) for (let j = 0; j < 3; j += 1) {
    const weight = ((i - j) ** 2) / 4;
    weightedObserved += weight * observed[i]![j]!;
    weightedExpected += weight * humanMarginal[i]! * reviewerMarginal[j]!;
  }
  return { qwk: 1 - weightedObserved / weightedExpected, meanLeniency: pairs.reduce((sum, { human, reviewer }) => sum + SCORE[reviewer] - SCORE[human], 0) / n };
}

/** A client on the current web process (a restart moves it to another port) that keeps the session cookie. */
function connect(): MentatClient {
  return new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
}

async function calibration(jar = cookie): Promise<Calibration> {
  const response = await fetch(`${environment.baseUrl}/api/tester/reviewer-calibration`, { headers: { cookie: jar } });
  expect(response.status).toBe(200);
  return await response.json() as Calibration;
}

/** An explicitly approved verification of the Reviewer; returns its calibration result once concluded. */
async function verify(launch: 'api' | 'cli' = 'api'): Promise<CalibrationResult> {
  referenceRequestsInRun = 0;
  const before = (await calibration()).results.length;
  let verificationId: string;
  if (launch === 'api') verificationId = (await client.verifyModel({ role: 'reviewer', approved: true })).verificationId;
  else verificationId = (JSON.parse(await environment.runCli(['models', 'verify', 'reviewer'])) as { verificationId: string }).verificationId;
  await expect.poll(async () => (await client.getModelVerification(verificationId)).classification, { timeout: 180_000 }).not.toBeNull();
  await expect.poll(async () => (await calibration()).results.length, { timeout: 60_000 }).toBe(before + 1);
  const result = (await calibration()).results[0]!;
  expect(result.verificationId).toBe(verificationId);
  return result;
}

describe('I17 acceptance: accordo e indulgenza del Reviewer sul set controllato, «non valutabile» e «da rieseguire» senza lanci automatici', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, limits: { reviewerCalibrationMinimumCases: MINIMUM_CASES } });
    client = connect();
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i17-admin@example.test', password: 'a-long-i17-admin-password', birthYear: 1985 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    reviewerConfigId = (await client.configureModel({ role: 'reviewer', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'reviewer', endpointCredentialId, apiKeyCredentialId: null, parameters: {} })).modelConfigId;
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    const self = (await client.listAccounts()).find(({ email }) => email === 'i17-admin@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
    await environment.runCli(['reference-cases', 'set-prompt-author', '--person', 'autore-prompt']);
    // The dashboard of «Oggi» opens only after the telemetry choice.
    await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) { provider.closeAllConnections(); const closed = once(provider, 'close'); provider.close(); await closed; }
  }, 60_000);

  it('dichiara riferimento e valutabilità, separa i guasti dai fail e dà «non valutabile» senza variabilità o con troppi pochi casi', async () => {
    const empty = await calibration();
    expect(empty).toMatchObject({
      reviewerStatus: 'experimental', independentVerification: 'incomplete', results: [],
      openingReference: { responses: 100, domain: 'main', qwkMin: 0.7, leniencyMax: 0.15, independentVerification: true },
      evaluability: { minimumCases: MINIMUM_CASES, requiresOutcomeVariety: true },
    });
    expect(empty.openingReference.text).toMatch(/100 risposte[\s\S]*QWK ≥ 0,70[\s\S]*indulgenza media ≤ \+0,15[\s\S]*verifica indipendente/);
    expect(empty.evaluability.text).toMatch(new RegExp(`almeno ${MINIMUM_CASES} casi[\\s\\S]*esiti umani diversi`));

    // Set v1: one case per category, every human outcome «pass».
    for (const [index, category] of CATEGORIES.entries()) await referenceCase(`CASO-${index + 1}`, category, [true, true]);
    const v1 = await cli<{ setId: string; version: number }>(['publish']);
    const first = await verify();
    expect(first).toMatchObject({
      setId: v1.setId, setVersion: v1.version, modelConfigId: reviewerConfigId, reviewerVersion: expect.any(String), promptVersion: expect.any(String),
      sample: { caseCount: 6, evaluableCases: 6, humanOutcomes: { pass: 6, partial: 0, fail: 0 } },
      evaluation: { status: 'not_evaluable', reason: 'no_outcome_variety' }, stale: false,
    });
    for (const category of CATEGORIES) expect(first.sample.composition[category]).toBe(1);
    expect(first.evaluation).not.toHaveProperty('qwk');

    // Set v2: four more cases with other human outcomes; the old result asks to be run again and stays readable.
    await referenceCase('CASO-7', 'pass_partial_boundary', [true, false]);
    await referenceCase('CASO-8', 'pass_partial_boundary', [true, false]);
    await referenceCase('CASO-9', 'fluent_wrong', [false, false]);
    await referenceCase('CASO-10', 'conceptual_error', [false, false]);
    const v2 = await cli<{ setId: string; version: number }>(['publish']);
    const afterSet = await calibration();
    expect(afterSet).toMatchObject({ rerunRequired: true, rerunReasons: ['set'], current: { setVersion: v2.version } });
    expect(afterSet.results).toEqual([expect.objectContaining({ verificationId: first.verificationId, stale: true, staleReasons: ['set'] })]);

    // Technical failures: one case refused by the provider, then the quota runs out; neither is a «fail».
    refuseFirstInRun = true;
    quotaFrom = 5;
    const faulty = await verify();
    quotaFrom = Number.POSITIVE_INFINITY;
    refuseFirstInRun = false;
    expect(faulty.sample.caseCount).toBe(10);
    expect(faulty.sample.technicalFailures).toMatchObject({ unevaluable: 1, notRun: 6 });
    expect(faulty.sample.evaluableCases).toBe(3);
    expect(faulty.sample.reviewerOutcomes.fail + faulty.sample.reviewerOutcomes.partial + faulty.sample.reviewerOutcomes.pass).toBe(3);
    expect(faulty.evaluation).toEqual({ status: 'not_evaluable', reason: 'too_few_cases' });
    expect(faulty.stale).toBe(false);

    // The same history, read in words by the tester.
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({ baseURL: environment.baseUrl! });
      const [name, ...value] = cookie.split('=');
      await context.addCookies([{ name: name!, value: value.join('='), url: environment.baseUrl! }]);
      const page = await context.newPage();
      await page.goto('/');
      const panel = page.getByTestId('tester-reviewer-calibration');
      await expect.poll(() => panel.textContent(), { timeout: 60_000 }).toMatch(/Reviewer sperimentale/);
      await expect.poll(() => panel.textContent(), { timeout: 60_000 }).toMatch(/3 valutabili/);
      const text = (await panel.textContent())!;
      expect(text).toMatch(/non valutabile/);
      expect(text).toMatch(/10 casi/);
      expect(text).toMatch(/3 valutabili/);
      expect(text).toMatch(/guasti tecnici[^\d]*7/i);
      expect(text).toMatch(/da rieseguire/);
      expect(text).toContain('Programmazione: 10');
      expect(text).toContain('Senza casi umani');
      expect(text).toContain('Salute');
      expect(text).toContain('3 su 10');
      expect(text).toMatch(/100 risposte/);
      expect(text).not.toMatch(/superat|approvat|autorizzat|pronto per il lancio/i);
    } finally {
      await browser.close();
    }
  }, 900_000);

  it('calcola QWK e indulgenza, rileva l’indulgenza eccessiva, segnala modello e prompt cambiati e non moltiplica i voti né i Reviewer', async () => {
    const markers = [...humanOf.keys()];
    const humanOutcome = (marker: string) => outcomeOf.get(humanOf.get(marker)!.join())!;

    // An accurate Reviewer but for one wrong answer judged half right.
    for (const marker of markers) script.set(marker, humanOf.get(marker)!);
    script.set('CASO-9', [true, false]);
    const accurate = await verify('cli');
    const accuratePairs = markers.map((marker) => ({ human: humanOutcome(marker), reviewer: outcomeOf.get((marker === 'CASO-9' ? [true, false] : humanOf.get(marker)!).join())! }));
    const accurateExpected = expected(accuratePairs);
    expect(accurate.sample).toMatchObject({ caseCount: 10, evaluableCases: 10, technicalFailures: { unevaluable: 0, notRun: 0, unavailable: 0, invalidVerdict: 0 } });
    expect(accurate.evaluation.status).toBe('evaluable');
    if (accurate.evaluation.status !== 'evaluable') throw new Error('Not evaluable.');
    expect(accurate.evaluation.qwk).toBeCloseTo(accurateExpected.qwk, 9);
    expect(accurate.evaluation.meanLeniency).toBeCloseTo(accurateExpected.meanLeniency, 9);
    expect((await calibration()).rerunRequired).toBe(false);

    // A new model for the role: the result asks to be run again; nothing starts by itself.
    const reviewerRequestsBefore = reviewerModels.length;
    const lenientConfigId = (await client.configureModel({ role: 'reviewer', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'reviewer-lenient',
      endpointCredentialId: (JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[]).find(({ kind }) => kind === 'provider_endpoint')!.credentialId,
      apiKeyCredentialId: null, parameters: {} })).modelConfigId;
    expect(lenientConfigId).not.toBe(reviewerConfigId);
    const afterModel = await calibration();
    expect(afterModel).toMatchObject({ rerunRequired: true, rerunReasons: ['model'], current: { modelConfigId: lenientConfigId } });
    expect(afterModel.results[0]).toMatchObject({ verificationId: accurate.verificationId, stale: true, staleReasons: ['model'] });
    await environment.restart();
    cookie = '';
    client = connect();
    await client.login({ identifier: 'i17-admin@example.test', password: 'a-long-i17-admin-password' });
    // Nothing started by itself, at the change or at the restart: a run started later would also show in the history read below,
    // which lists exactly the approved launches.
    expect(reviewerModels.length).toBe(reviewerRequestsBefore);
    expect((await calibration()).results.length).toBe(afterModel.results.length);
    // Only an approved launch starts it; the reading is not a launcher.
    expect((await fetch(`${environment.baseUrl}/api/models/verify`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ role: 'reviewer' }) })).status).toBe(400);
    expect([404, 405]).toContain((await fetch(`${environment.baseUrl}/api/tester/reviewer-calibration`, { method: 'POST', headers: { cookie } })).status);

    // A lenient Reviewer: everything «pass».
    for (const marker of markers) script.set(marker, [true, true]);
    const lenient = await verify();
    const lenientExpected = expected(markers.map((marker) => ({ human: humanOutcome(marker), reviewer: outcomeOf.get('true,true')! })));
    if (lenient.evaluation.status !== 'evaluable') throw new Error('Not evaluable.');
    expect(lenient.modelConfigId).toBe(lenientConfigId);
    expect(lenient.evaluation.meanLeniency).toBeCloseTo(lenientExpected.meanLeniency, 9);
    expect(lenient.evaluation.meanLeniency).toBeGreaterThan(0.15);
    expect(lenient.evaluation.qwk).toBeCloseTo(lenientExpected.qwk, 9);
    const lenientReading = await calibration();
    // Still experimental: a metric is not an authorization, and the opening reference also asks for 100 answers and an independent check.
    expect(lenientReading).toMatchObject({ reviewerStatus: 'experimental', independentVerification: 'incomplete' });
    expect(JSON.stringify(lenientReading)).not.toMatch(/"(approved|launchAuthorized|passed|validated)"\s*:\s*true/);
    // No case text in the reading.
    for (const marker of markers) expect(JSON.stringify(lenientReading)).not.toContain(marker);

    // The same cases again: one vote per case per run, never summed across runs, always the one configured Reviewer.
    const before = referenceRequests.length;
    const again = await verify();
    expect(referenceRequests.slice(before).sort()).toEqual([...markers].sort());
    expect(disclosedDomains).toEqual([]);
    expect(again.sample).toEqual(lenient.sample);
    expect(again.evaluation).toEqual(lenient.evaluation);
    expect(new Set(reviewerModels.slice(reviewerRequestsBefore))).toEqual(new Set(['reviewer-lenient']));
    const history = (await calibration()).results;
    expect(history.map(({ verificationId }) => verificationId).slice(0, 3)).toEqual([again.verificationId, lenient.verificationId, accurate.verificationId]);
    expect(history.find(({ verificationId }) => verificationId === accurate.verificationId)?.evaluation).toEqual(accurate.evaluation);

    // A new prompt version: the latest result asks to be run again, with its versions still readable.
    await environment.restart({ reviewerPromptVersion: 'reviewer-prompt-i17-v2' });
    cookie = '';
    client = connect();
    await client.login({ identifier: 'i17-admin@example.test', password: 'a-long-i17-admin-password' });
    const afterPrompt = await calibration();
    expect(afterPrompt).toMatchObject({ rerunRequired: true, rerunReasons: ['prompt'], current: { promptVersion: 'reviewer-prompt-i17-v2' } });
    expect(afterPrompt.results[0]).toMatchObject({ verificationId: again.verificationId, stale: true, staleReasons: ['prompt'], promptVersion: again.promptVersion });
    expect(afterPrompt.results[0]!.promptVersion).not.toBe('reviewer-prompt-i17-v2');

    // Without the tester view, nothing.
    await client.setTesterView({ active: false });
    expect((await fetch(`${environment.baseUrl}/api/tester/reviewer-calibration`, { headers: { cookie } })).status).toBe(403);
    await client.setTesterView({ active: true });
  }, 1_200_000);
});
