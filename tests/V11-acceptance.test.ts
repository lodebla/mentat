// File: tests/V11-acceptance.test.ts
// Acceptance test scritto PRIMA dell'implementazione di V11, solo dal ticket e dalla spec Review; l'implementer può adattarlo annotando
// le modifiche in decisions/V11.md, senza indebolirlo.
//
// Reali (integration/mvp): GET /api/review-plan con `reentry { eventId, referenceProjectId, referenceNodeId, orderReason }`; fatti
// `review_plan_versioned`, `review_reentry_distributed`, `review_session_started`; GET /api/projects/:id/memory?atSeq=; comandi di review;
// CLI `create-test-account`; «Oggi» con region 'Oggi', lista 'Piano di oggi per progetto', region 'Review di <tema>', «Prossimo ripasso»,
// region 'Review di oggi fatte' con lista 'Verificati' (V04/V07).
// API e pagina ipotizzate (adattare senza indebolire i comportamenti verificati):
// - nessun campo API nuovo: il piano del rientro ha le stesse chiavi del piano ordinario e nessun dato su assenza, perse o debito;
// - la scheda di review del progetto è l'elemento della lista 'Piano di oggi per progetto' il cui titolo è
//   `Review · <tema> · <n> concetti · ~<m> min` (n = concetti distinti del piano del progetto, m = minuti stimati per eccesso);
//   l'unica altra riga di testo è `reentry.orderReason`; i comandi sono pulsanti il cui nome accessibile inizia per «Inizia»,
//   «Sessione lampo» e «Non ora»;
// - «Non ora» è uno stato della sola visita: nessun comando, nessun fatto; il focus resta su un elemento della pagina, un `role=status`
//   lo dice in parole; un nuovo caricamento di «Oggi» è una nuova visita e la scheda torna;
// - la lista 'Sessioni aperte o sospese' di «Oggi» ha un comando «Riprendi …» per la sessione di studio sospesa del progetto, che apre la
//   vista di studio senza passare dalla review;
// - la conclusione ('Review di oggi fatte') contiene una frase con «nei prossimi giorni» quando l'esito del campione ha distribuito altre
//   review (fatto V09) e un comando «Riprendi la sessione su …»;
// - il flusso browser è guidato da questo file con Chromium di @playwright/test contro web e worker reali, su un account di prova, con
//   l'orologio iniettato spostato da `environment.restart()`: nessun ingresso di test nel worker, nessuna scrittura diretta nel database.
// Fuori da questo file: la verifica con screen reader reale (NVDA o VoiceOver), da registrare in decisions/V11.md.
import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt, ExerciseView } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
type PlanItem = { targetId: string; conceptId: string; reason: string; estimatedDurationSeconds: number };
type ReviewPlan = {
  version: number; planDay: string; calculatedAt: string; budgetSeconds: number; timeZone: string; totalEstimatedSeconds: number;
  projects: { projectId: string; reviewId: string; status: string; estimatedSeconds: number; items: PlanItem[] }[];
  reentry: { eventId: string; occurredAt: string; referenceProjectId: string; referenceNodeId: string | null; orderReason: string | null } | null;
};
type HistoryEvent = { type: string; seq: number; data: Record<string, unknown> };
type MemoryEntry = { targetId: string; targetRevision: string; memory: Record<string, unknown> };
type Distribution = { reentryEventId: string; days: { planDay: string; targetIds: string[] }[]; deferredTargetIds: string[] };

const ADMIN_EMAIL = 'v11-admin@example.test';
const EMAIL = 'v11-prova@example.test';
const PASSWORD = 'a-long-v11-password';
const TOPIC = 'System Design';
const DAY = 86_400_000;
const START = Date.parse('2026-11-17T10:00:00.000Z');
const ITEM_SECONDS = 45;
const REASON = /^Partendo da ciò che serve per Sharding\.?$/i;
/** Words of a reproach: the absence, the days gone, the reviews lost or left behind, a debt. */
const ABSENCE = /rientr|assenz|bentornat|giorni (fa|passat|trascors)|da \d+ giorni|\bpers[ei]\b|saltat|arretrat|debito|in ritardo|mancat/i;
const ABSENCE_DATA = /missed|backlog|overdue|debt|absence|away|daysSince|elapsed|skipped|lost/i;
const REMEMBERED_CONCEPT = /(Repliche|Sharding)[^.]*\b(ricordat|memorizzat|padroneggiat|consolidat|acquisit)/i;
const performanceId = crypto.randomUUID();

// Repliche ← Sharding. The last effective study is on s1 (Sharding): the return starts from its prerequisite.
const ROADMAP = {
  concepts: [{ id: 'replicas', title: 'Repliche', prerequisiteIds: [] as string[] }, { id: 'sharding', title: 'Sharding', prerequisiteIds: ['replicas'] }],
  targets: [{ id: 'r1', conceptId: 'replicas' }, { id: 'r2', conceptId: 'replicas' }, { id: 's1', conceptId: 'sharding' }],
};

let nowMs = START;
let environment: TestEnvironment | undefined;
let provider: Server | undefined;
let providerUrl = '';
let client: MentatClient;
let cookie = '';
let generated = 0;
let browser: Browser | undefined;
let context: BrowserContext | undefined;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function userText(input: ProviderInput): string {
  const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
}

function stream(response: ServerResponse, model: string, name: string, output: unknown): void {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(`data: ${JSON.stringify({
    id: 'controlled', object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }],
  })}\n\n`);
  response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
  response.end('data: [DONE]\n\n');
}

const providerServer = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    const name = input.tools[0]!.function.name;
    if (input.model === 'roadmap') {
      stream(response, input.model, name, {
        version: '1',
        concepts: ROADMAP.concepts.map((concept) => ({ ...concept, estimatedMinutes: 30 })),
        targets: ROADMAP.targets.map(({ id, conceptId }) => ({ id, conceptId, revision: '1', statement: `Spiegare ${id}`, requiredLevel: 2 })),
        performances: [{ id: performanceId, description: 'Progettare sistemi', conceptIds: ROADMAP.concepts.map(({ id }) => id) }],
      });
    } else if (input.model === 'generator' && name === 'submit_exercise_decision') {
      const preparation = JSON.parse(userText(input)) as { draft?: object };
      stream(response, input.model, name, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft });
    } else if (input.model === 'generator') {
      const preparation = JSON.parse(userText(input)) as { itemId?: string; targetId?: string; targetRevision?: string };
      stream(response, input.model, 'submit_exercise_draft', { item: {
        itemId: preparation.itemId ?? `v11-item-${++generated}`, knowledgeTarget: preparation.targetId ?? 'r1', targetRevision: preparation.targetRevision ?? '1',
        memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${generated})`,
        ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: ITEM_SECONDS, version: 1, status: 'draft',
      } });
    } else if (input.model === 'solver') {
      stream(response, input.model, 'submit_solver_feedback', { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
    } else if (input.model === 'tutor') {
      stream(response, input.model, name, { conceptId: 'replicas', intent: 'Commentare la prova', presentation: { message: 'Vediamo il prossimo ripasso.' } });
    } else {
      response.writeHead(500).end();
    }
  });
});

async function signIn(): Promise<void> {
  cookie = '';
  client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: authenticatedFetch });
  await client.login({ identifier: EMAIL, password: PASSWORD });
}

/** An operator's instance with the models configured, and a test account («account di prova») created by the CLI, signed in. */
async function start(): Promise<void> {
  cookie = '';
  generated = 0;
  nowMs = START;
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => new Date(nowMs) } });
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: ADMIN_EMAIL, password: PASSWORD, birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  // The instance's telemetry choices are the administrator's: without them every account's home asks for them before «Oggi».
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
  await environment.runCli(['create-test-account', '--email', EMAIL, '--password', PASSWORD, '--birth-year', '1990', '--json']);
  await signIn();
  expect((await client.getSession()).isTestAccount).toBe(true);
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false } });
}

/** Moves the injected clock: web and worker restart and read it again; signing in is an access, never study. */
async function travel(days: number): Promise<void> {
  nowMs = environment!.clock.now().getTime() + days * DAY;
  await environment!.restart();
  await signIn();
}

async function reviewPlan(): Promise<ReviewPlan> {
  const response = await authenticatedFetch(`${environment!.baseUrl}/api/review-plan`);
  expect(response.status).toBe(200);
  return await response.json() as ReviewPlan;
}

const planOf = (plan: ReviewPlan, projectId: string) => plan.projects.find((project) => project.projectId === projectId);
const planTargets = (plan: ReviewPlan, projectId: string) => (planOf(plan, projectId)?.items ?? []).map(({ targetId }) => targetId);

async function historyOf(projectId: string): Promise<HistoryEvent[]> {
  const events: HistoryEvent[] = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(projectId, before, 100);
    events.push(...(page.events as unknown as HistoryEvent[]));
    if (page.nextBefore === null) return events.sort((left, right) => left.seq - right.seq);
    before = page.nextBefore;
  }
}

const planVersions = (events: readonly HistoryEvent[]) => events.filter(({ type }) => type === 'review_plan_versioned');
const distributions = (events: readonly HistoryEvent[]) => events.filter(({ type }) => type === 'review_reentry_distributed').map(({ data }) => data as unknown as Distribution);

async function memoryOf(projectId: string): Promise<MemoryEntry[]> {
  const lastSeq = Math.max(0, ...(await historyOf(projectId)).map(({ seq }) => seq));
  const response = await authenticatedFetch(`${environment!.baseUrl}/api/projects/${projectId}/memory?atSeq=${lastSeq}`);
  expect(response.status).toBe(200);
  return (await response.json() as { memory: MemoryEntry[] }).memory;
}

async function approvedProject(): Promise<string> {
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic: TOPIC, goal: { expectedKnowledge: 'Repliche e sharding', expectedCapabilities: 'Progettare sistemi' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Progettare sistemi' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version! });
  // A second ready item per target: a review does not reuse the item a target was learned with.
  const preparations: AcceptedReceipt[] = [];
  for (const { id } of [...ROADMAP.targets, ...ROADMAP.targets]) preparations.push(await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: id, level: 2 }));
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    return preparations.every(({ workId }) => snapshot.exercisePreparations?.some((entry) => entry.workId === workId && entry.status === 'admitted'));
  }, { timeout: 180_000 }).toBe(true);
  return projectId;
}

async function answerExercise(projectId: string, exercise: ExerciseView): Promise<void> {
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
  await expect.poll(async () => (await client.getExercise(projectId, exercise.exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'effortful' });
  await expect.poll(async () => (await client.getExercise(projectId, exercise.exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
}

async function passTarget(projectId: string, targetId: string): Promise<void> {
  const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
  const exerciseId = receipt.refs.exerciseId!;
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
  await answerExercise(projectId, await client.getExercise(projectId, exerciseId));
}

/** A study session on «Repliche», where r1, r2 and then s1 are learned: the last effective study is on Sharding. */
async function study(projectId: string): Promise<string> {
  const activated = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replicas' });
  for (const targetId of ['r1', 'r2', 's1']) await passTarget(projectId, targetId);
  return activated.refs.sessionId!;
}

async function openSessionExercise(projectId: string, sessionId: string, known: readonly string[]): Promise<ExerciseView> {
  let exercise: ExerciseView | undefined;
  await expect.poll(async () => {
    exercise = ((await client.getProject(projectId)).exercises ?? [])
      .find((entry) => entry.sessionId === sessionId && entry.phase === 'awaiting_answer' && !known.includes(entry.exerciseId));
    return exercise?.phase ?? null;
  }, { timeout: 60_000 }).toBe('awaiting_answer');
  return exercise!;
}

/** A new visit of «Oggi» in a fresh browser context signed in with the API session (the server may have moved port after a restart). */
async function visitToday(): Promise<Page> {
  await context?.close();
  context = await browser!.newContext({ baseURL: environment!.baseUrl! });
  const separator = cookie.indexOf('=');
  await context.addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: environment!.baseUrl! }]);
  const page = await context.newPage();
  await page.goto('/');
  await page.getByRole('region', { name: 'Oggi', exact: true }).waitFor({ timeout: 60_000 });
  return page;
}

/** Moves the focus with Tab only, as a keyboard user does; true once the control holds the focus. */
async function tabTo(page: Page, control: Locator, maxPresses = 80): Promise<boolean> {
  for (let press = 0; press <= maxPresses; press += 1) {
    if (await control.evaluate((element) => element === document.activeElement)) return true;
    await page.keyboard.press('Tab');
  }
  return false;
}

const textLines = async (locator: Locator) => (await locator.innerText()).split('\n').map((line) => line.trim()).filter(Boolean);

describe('V11 acceptance: il rientro è una review ordinaria con il solo motivo dell’ordine, «Non ora» non cambia nulla e lo studio resta raggiungibile', () => {
  beforeAll(async () => {
    provider = providerServer;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    providerUrl = `http://127.0.0.1:${address.port}/v1`;
    browser = await chromium.launch({ timeout: 90_000 });
  }, 120_000);

  afterEach(async () => {
    try {
      await context?.close();
    } finally {
      context = undefined;
      try {
        await environment?.close();
      } finally {
        environment = undefined;
      }
    }
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    if (provider?.listening) {
      const closed = once(provider, 'close');
      provider.close();
      await closed;
    }
  }, 60_000);

  it('il piano del rientro ha la forma ordinaria, senza dati di assenza, review perse o debito, e un solo motivo coerente col riferimento', async () => {
    await start();
    const projectId = await approvedProject();
    const ordinary = await reviewPlan();
    expect(ordinary.reentry).toBeNull();
    await study(projectId);

    await travel(10);
    const plan = await reviewPlan();
    // The reason names the node of the last effective study (Sharding), and the plan starts from its prerequisite.
    expect(plan.reentry).toMatchObject({ referenceProjectId: projectId, referenceNodeId: 'sharding' });
    expect(plan.reentry!.orderReason).toMatch(REASON);
    expect(planTargets(plan, projectId)).toEqual(['r1', 's1']);
    expect(planOf(plan, projectId)!.status).toBe('proposed');
    expect(plan.totalEstimatedSeconds).toBeLessThanOrEqual(plan.budgetSeconds);

    // The same fields as a day without a return: nothing counts the days away, the reviews missed or the backlog.
    expect(Object.keys(plan).sort()).toEqual(Object.keys(ordinary).sort());
    expect(Object.keys(planOf(plan, projectId)!).sort()).toEqual(['estimatedSeconds', 'items', 'projectId', 'reviewId', 'status']);
    expect(Object.keys(plan.reentry!).sort()).toEqual(['eventId', 'occurredAt', 'orderReason', 'referenceNodeId', 'referenceProjectId']);
    expect(JSON.stringify(plan)).not.toMatch(ABSENCE_DATA);
    expect(plan.reentry!.orderReason).not.toMatch(ABSENCE);

    // A reload is the same proposal, never a second return.
    const again = await reviewPlan();
    expect(again.version).toBe(plan.version);
    expect(again.reentry!.eventId).toBe(plan.reentry!.eventId);
  }, 900_000);

  it('Playwright su account di prova dopo il clock: scheda ordinaria col motivo, «Non ora» da tastiera senza effetti, studio ripreso e conclusione senza crediti', async () => {
    await start();
    const projectId = await approvedProject();
    const studySessionId = await study(projectId);
    // The study session on «Repliche» is left suspended: the learner moved on to «Sharding» before the pause (no study there).
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: (await client.getProject(projectId)).focus.activationVersion, nodeId: 'sharding', access: 'learner_request' });
    await expect.poll(async () => (await client.getProject(projectId)).focus.sessions.find(({ sessionId }) => sessionId === studySessionId)?.status, { timeout: 30_000 }).toBe('suspended');
    await travel(10);
    const plan = await reviewPlan();
    expect(plan.reentry!.orderReason).toMatch(REASON);
    const items = planOf(plan, projectId)!.items;
    const title = `Review · ${TOPIC} · ${new Set(items.map(({ conceptId }) => conceptId)).size} concetti · ~${Math.ceil(planOf(plan, projectId)!.estimatedSeconds / 60)} min`;
    expect(title).toBe(`Review · ${TOPIC} · 2 concetti · ~2 min`);
    const historyBefore = await historyOf(projectId);
    const memoryBefore = await memoryOf(projectId);

    // The ordinary card: its title, the one reason sentence, and the three commands; no word on the absence anywhere in «Oggi».
    let page = await visitToday();
    let today = page.getByRole('region', { name: 'Oggi', exact: true });
    let card = today.getByRole('list', { name: 'Piano di oggi per progetto' }).getByRole('listitem').filter({ has: page.getByText(title, { exact: true }) });
    await card.waitFor({ timeout: 60_000 });
    expect(await card.count()).toBe(1);
    const buttons = (await card.getByRole('button').allInnerTexts()).map((text) => text.trim());
    // The number of reviews stays in the card's body (V04), between the title and the reason.
    expect((await textLines(card)).filter((line) => !buttons.includes(line))).toEqual([title, `${items.length} review`, plan.reentry!.orderReason]);
    for (const name of [/^Inizia/, /^Sessione lampo/, /^Non ora/]) expect(await card.getByRole('button', { name }).count()).toBe(1);
    expect(await card.innerText()).not.toMatch(ABSENCE);
    expect(await today.innerText()).not.toMatch(ABSENCE);

    // «Non ora» by keyboard: the card goes for this visit, the focus stays on the page and a status says it in words.
    const notNow = card.getByRole('button', { name: /^Non ora/ });
    expect(await tabTo(page, notNow)).toBe(true);
    await page.keyboard.press('Enter');
    await expect.poll(() => card.count(), { timeout: 10_000 }).toBe(0);
    expect(await page.evaluate(() => document.activeElement !== null && document.activeElement !== document.body)).toBe(true);
    await expect.poll(async () => (await today.getByRole('status').allInnerTexts()).join(' '), { timeout: 10_000 }).toMatch(/\p{L}{3,}/u);
    expect((await today.getByRole('status').allInnerTexts()).join(' ')).not.toMatch(ABSENCE);

    // Nothing changed on the server: the same plan version and facts, the same memory (`dueAt` included), no review started or completed.
    const afterNotNow = await reviewPlan();
    expect(afterNotNow.version).toBe(plan.version);
    expect(planOf(afterNotNow, projectId)).toEqual(planOf(plan, projectId));
    const historyAfter = await historyOf(projectId);
    expect(JSON.stringify(planVersions(historyAfter))).toBe(JSON.stringify(planVersions(historyBefore)));
    expect(historyAfter.map(({ type }) => type)).toEqual(historyBefore.map(({ type }) => type));
    expect(await memoryOf(projectId)).toEqual(memoryBefore);

    // The suspended study session is still reachable, and opening it is not routed through the review.
    const open = today.getByRole('list', { name: 'Sessioni aperte o sospese' });
    await open.waitFor({ timeout: 30_000 });
    expect(await open.innerText()).toContain(TOPIC);
    const resume = open.getByRole('link', { name: /^Riprendi/ }).or(open.getByRole('button', { name: /^Riprendi/ })).first();
    expect(await tabTo(page, resume)).toBe(true);
    await page.keyboard.press('Enter');
    await page.waitForURL(new RegExp(projectId), { timeout: 30_000 });
    expect(await page.getByRole('region', { name: `Review di ${TOPIC}` }).count()).toBe(0);
    expect(await page.getByRole('dialog').count()).toBe(0);
    expect((await client.getProject(projectId)).focus.activeSessionId).toBe(studySessionId);
    // The keyboard focus is not lost: it stays on the row of the resumed session in «Sessioni aperte o sospese».
    await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('[aria-label="Sessioni aperte o sospese"]'))), { timeout: 30_000 }).toBe(true);
    expect((await historyOf(projectId)).filter(({ type }) => type === 'review_session_started')).toEqual([]);

    // A new visit of «Oggi» shows the same card again: «Non ora» hid it for the visit only.
    page = await visitToday();
    today = page.getByRole('region', { name: 'Oggi', exact: true });
    card = today.getByRole('list', { name: 'Piano di oggi per progetto' }).getByRole('listitem').filter({ has: page.getByText(title, { exact: true }) });
    await card.waitFor({ timeout: 60_000 });
    expect((await reviewPlan()).version).toBe(plan.version);

    // «Inizia» by keyboard opens the ordinary review: no label of its own there either.
    const begin = card.getByRole('button', { name: /^Inizia/ });
    expect(await tabTo(page, begin)).toBe(true);
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await client.getProject(projectId)).review?.status ?? null, { timeout: 60_000 }).toBe('started');
    const review = page.getByRole('region', { name: `Review di ${TOPIC}` });
    await review.getByRole('heading', { name: 'Review · 1 di 2 · circa 2 min', exact: true }).waitFor({ timeout: 60_000 });
    expect(await review.innerText()).not.toMatch(ABSENCE);

    // Both samples answered; «Prossimo ripasso» by keyboard each time.
    const reviewSessionId = (await client.getProject(projectId)).review!.sessionId;
    const seen: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const exercise = await openSessionExercise(projectId, reviewSessionId, seen);
      seen.push(exercise.exerciseId);
      await answerExercise(projectId, exercise);
      const next = review.getByRole('button', { name: 'Prossimo ripasso' });
      await expect.poll(() => next.isEnabled(), { timeout: 60_000 }).toBe(true);
      await next.focus();
      await page.keyboard.press('Enter');
    }

    // The conclusion: the verified targets in words, the other reviews «nei prossimi giorni», no concept declared remembered from a sample.
    const done = review.getByRole('region', { name: 'Review di oggi fatte' });
    await done.waitFor({ timeout: 60_000 });
    expect((await done.getByRole('list', { name: 'Verificati' }).getByRole('listitem').allInnerTexts()).map((text) => text.trim()).sort()).toEqual(['Spiegare r1', 'Spiegare s1']);
    const conclusion = await done.innerText();
    expect(conclusion).toMatch(/nei prossimi giorni/i);
    expect(conclusion).not.toMatch(REMEMBERED_CONCEPT);
    expect(conclusion).not.toMatch(ABSENCE);
    expect(conclusion).not.toMatch(/\d+\s*%|punt[io]|\b\d+\s*\/\s*\d+\b/);
    expect(await done.getByRole('button', { name: /^Riprendi la sessione su/ }).or(done.getByRole('link', { name: /^Riprendi la sessione su/ })).count()).toBe(1);
    // The sentence rests on a real distribution of the residual review of «Repliche».
    await expect.poll(async () => distributions(await historyOf(projectId)).length, { timeout: 60_000 }).toBeGreaterThan(0);
    const distribution = distributions(await historyOf(projectId)).at(-1)!;
    expect(distribution.reentryEventId).toBe(plan.reentry!.eventId);
    expect([...distribution.days.flatMap(({ targetIds }) => targetIds), ...distribution.deferredTargetIds]).toContain('r2');
    // The sample credits only its own target: r2 keeps its memory.
    expect((await memoryOf(projectId)).find(({ targetId }) => targetId === 'r2')).toEqual(memoryBefore.find(({ targetId }) => targetId === 'r2'));
  }, 1_200_000);
});
