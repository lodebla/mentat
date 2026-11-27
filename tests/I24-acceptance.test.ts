// File: tests/I24-acceptance.test.ts
// Acceptance test scritto PRIMA dell'implementazione di I24, solo dal ticket e dalla spec Iterazione (storie 74–77, «Ciclo di iterazione»,
// «Prerequisiti dichiarati», Further Notes «Presentazione da prototipare»); l'implementer può adattarlo annotando le modifiche in
// decisions/I24.md, senza indebolirlo.
//
// Reali (integration/mvp): lettura personale `GET /api/projects/:id/progress-reading?from&to` (`PersonalProgressReading`: `measures[]` con
// `version`, `denominator`, `unmeasured`, `context { domain, roadmapVersions, targetRevisions[{targetId, revision, requiredLevel}],
// exerciseTypes, … }`, `currentMastery[].state` mastered|to_reconfirm|learning|unseen, `observedRecall`, `retention.windows[].status`
// assessable|not_assessable, `velocity.perimeter.directlyComparable`, `fsrs`, `realSample`); pannelli `progress-reading-<id>` («Padronanza
// corrente», «Ricordo osservato», «Stima FSRS», `retention-7`, `retention-30`, `measure-<id>`), `personal-dashboard-<id>` («Guasti tecnici
// senza voto»), `costs-<id>` («non disponibile», «N chiamate senza costo noto»), vista tester `tester-elo-<id>` (statusText «stima
// iniziale (prior)», stateText «ricalcolato»); patch della roadmap (`requestRoadmapPatch`, `confirm_roadmap_patch`, operazioni
// `update_target`/`same_objective` e `add_concept`); `contest_evaluation`; `MEASURE_DEFINITIONS` (`learned-targets-v1`, …,
// `retention-30d-v1`); `/admin` e `GET /api/admin/status` (F25, ramo ticket/F25).
// Ipotizzate: vedi l'elenco in testa alla bozza (confronto fra periodi, prerequisiti, documenti, parole della vista tester).
// Nessun accesso diretto al database; orologio iniettato; provider copionato al confine pi-ai.
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { chromium, expect as browserExpect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
type Measure = { id: string; version: string; value: number; denominator: { description: string; value: number }; sampleSize: number; unmeasured: { count: number }; context: { domain: string; roadmapVersions: string[]; targetRevisions: { targetId: string; revision: string; requiredLevel: number }[]; exerciseTypes: string[] } };
type Reading = {
  period: { from: string; to: string };
  measures: Measure[];
  currentMastery: { targetId: string; revision: string; state: string }[];
  history: { targets: { targetId: string; learnedAt: string; revision: string }[] };
  retention: { windows: { days: number; status: 'assessable' | 'not_assessable'; sampleSize: number; denominator: { value: number } }[] };
  velocity: { perimeter: { directlyComparable: boolean; addedTargetIds: string[] } };
  fsrs: unknown[];
  realSample: boolean;
};
type Difference = { dimension: string; first: string[]; second: string[]; text: string };
type Comparison = {
  first: Reading & { projectId: string; domain: string; readTogether: { velocity: unknown; recall: unknown } };
  second: Reading & { projectId: string; domain: string; readTogether: { velocity: unknown; recall: unknown } };
  comparability: { directlyComparable: boolean; differences: Difference[] };
  interpretation: string;
};

const DAY = 86_400_000;
const START = Date.parse('2026-12-01T09:00:00.000Z');
const PASSWORD = 'a-long-i24-author-password';
const AUTHOR = 'i24-autore@example.test';
const OTHER = { email: 'i24-bruno@example.test', password: 'a-long-i24-bruno-password' };
const performanceId = crypto.randomUUID();
const TARGETS = ['t1', 't2'];
const INTERACTIVE_ROLES = new Set(['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'listbox', 'menuitem', 'tab', 'switch', 'slider', 'spinbutton', 'searchbox']);
const PREREQUISITES: [string, RegExp[]][] = [
  ['basi giuridiche e conservazione', [/(base|basi) giuridic/i, /conservazion/i]],
  ['minori', [/minor/i]],
  ['accordi e localizzazioni dei provider', [/provider/i, /(accord|localizzazion|trasferiment)/i]],
  ['OAuth nel servizio gestito', [/OAuth/]],
  ['diritti e supporto', [/diritti/i, /supporto/i]],
  ['DPIA', [/DPIA/]],
  ['sicurezza indipendente', [/sicurezza/i, /indipendent/i]],
  ['Reviewer e privacy', [/Reviewer/, /privacy/i]],
  ['marchio e uso presso istituzioni o aziende', [/marchio/i, /(istituzion|aziend)/i]],
];
const STATES = ['non verificato', 'in verifica', 'verificato'];

let nowMs = START;
let environment: TestEnvironment;
let provider: Server;
let browser: Browser;
let providerUrl = '';
let itemType: 'completion' | 'multiple_choice' = 'completion';
let generated = 0;
let nextPatch: unknown = null;
const author = { cookie: '', client: undefined as unknown as MentatClient };
const other = { cookie: '', client: undefined as unknown as MentatClient };

function connect(account: { cookie: string; client: MentatClient }): void {
  account.client = new MentatClient({
    baseUrl: environment.baseUrl!,
    fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (account.cookie) headers.set('cookie', account.cookie);
      const response = await fetch(input, { ...init, headers });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) account.cookie = setCookie.split(';', 1)[0] ?? '';
      return response;
    },
  });
}

function userText(input: ProviderInput): string {
  const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
}

function stream(response: ServerResponse, model: string, name: string, output: unknown): void {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
  response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
  response.end('data: [DONE]\n\n');
}

// Roadmap of two concepts (t1, t2, level 2); patches from `nextPatch`; items of the current `itemType`, all answered «LEFT JOIN».
function providerHandler(request: import('node:http').IncomingMessage, response: ServerResponse): void {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    const name = input.tools[0]!.function.name;
    if (name === 'propose_roadmap_patch') {
      stream(response, input.model, name, nextPatch);
    } else if (input.model === 'roadmap') {
      stream(response, input.model, name, {
        version: '1',
        concepts: TARGETS.map((id) => ({ id: `c-${id}`, title: `Concetto ${id}`, estimatedMinutes: 30, prerequisiteIds: [] })),
        targets: TARGETS.map((id) => ({ id, conceptId: `c-${id}`, revision: '1', statement: `Spiegare ${id}`, requiredLevel: 2 })),
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: TARGETS.map((id) => `c-${id}`) }],
      });
    } else if (input.model === 'generator' && name === 'submit_exercise_decision') {
      stream(response, input.model, name, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(userText(input)) as { draft?: object }).draft });
    } else if (input.model === 'generator') {
      const preparation = JSON.parse(userText(input)) as { itemId?: string; targetId?: string; targetRevision?: string; level?: number };
      const common = { itemId: preparation.itemId ?? `i24-item-${++generated}`, knowledgeTarget: preparation.targetId ?? 't1', targetRevision: preparation.targetRevision ?? '1',
        difficultyBand: 'intermediate', level: preparation.level ?? 2, estimatedDurationSeconds: 45, version: 1, status: 'draft' };
      stream(response, input.model, 'submit_exercise_draft', { item: itemType === 'completion'
        ? { ...common, memoryMeasurement: 'recall', type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${generated})`, ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }] }
        : { ...common, memoryMeasurement: 'none', type: 'multiple_choice', prompt: `Quale join conserva le righe di sinistra? (scelta ${generated})`, options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }] } });
    } else if (input.model === 'solver') {
      stream(response, input.model, 'submit_solver_feedback', { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
    } else {
      response.writeHead(500).end();
    }
  });
}

async function signIn(account: { cookie: string; client: MentatClient }, email: string, password: string): Promise<void> {
  account.cookie = '';
  connect(account);
  await account.client.login({ identifier: email, password });
}

/** Moves the injected clock: web and worker restart and read it again. */
async function advance(ms: number): Promise<void> {
  nowMs = environment.clock.now().getTime() + ms;
  await environment.restart();
  await signIn(author, AUTHOR, PASSWORD);
  await signIn(other, OTHER.email, OTHER.password);
}

const iso = (ms: number) => new Date(ms).toISOString();
const now = () => environment.clock.now().getTime();

async function waitAdmitted(projectId: string, targetIds: readonly string[], level: 1 | 2 = 2): Promise<void> {
  const preparations: AcceptedReceipt[] = [];
  for (const targetId of targetIds) preparations.push(await author.client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level }));
  await expect.poll(async () => {
    const snapshot = await author.client.getProject(projectId);
    return preparations.every(({ workId }) => snapshot.exercisePreparations?.some((entry) => entry.workId === workId && entry.status === 'admitted'));
  }, { timeout: 180_000 }).toBe(true);
}

async function approvedProject(topic: string): Promise<string> {
  const { projectId } = await author.client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await author.client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  await author.client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await author.client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await author.client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await author.client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await author.client.getProject(projectId)).roadmap!.version! });
  return projectId;
}

async function administer(projectId: string, targetId: string, level: 1 | 2 = 2): Promise<string> {
  const receipt = await author.client.administerExercise(projectId, { commandId: newCommandId(), targetId, level });
  const exerciseId = receipt.refs.exerciseId!;
  await expect.poll(async () => (await author.client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
  return exerciseId;
}

async function answer(projectId: string, exerciseId: string, type: 'completion' | 'multiple_choice'): Promise<void> {
  const response = type === 'completion'
    ? { type: 'completion' as const, answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] }
    : { type: 'multiple_choice' as const, selectedOptionIds: ['o1'] };
  await author.client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response } });
  await expect.poll(async () => (await author.client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await author.client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
  await expect.poll(async () => (await author.client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
}

/** t1 to a new revision at level 3 (same objective) and a new concept with target n1: the perimeter changes. */
async function patchRoadmap(projectId: string): Promise<string> {
  nextPatch = { operations: [
    { type: 'update_target', targetId: 't1', change: { kind: 'same_objective', statement: 'Spiegare t1 con un esempio', requiredLevel: 3 } },
    { type: 'add_concept', concept: { id: 'c-n1', title: 'Concetto n1', estimatedMinutes: 30, prerequisiteIds: [] }, targets: [{ id: 'n1', revision: '1', statement: 'Spiegare n1', requiredLevel: 2 }] },
  ] };
  const roadmapVersion = (await author.client.getProject(projectId)).roadmap!.version!;
  await author.client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: roadmapVersion, request: 'Precisa t1 e aggiungi n1' });
  await expect.poll(async () => (await author.client.getProject(projectId)).roadmapPatch?.status ?? null, { timeout: 90_000 }).toBe('proposed');
  const proposed = await author.client.getProject(projectId);
  const confirmed = await fetch(`${environment.baseUrl}/api/projects/${projectId}/commands/confirm_roadmap_patch`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: author.cookie },
    body: JSON.stringify({ commandId: newCommandId(), workId: proposed.roadmapPatch!.workId, expectedRoadmapVersion: proposed.roadmap!.version, expectedPatchVersion: proposed.roadmapPatch!.version }),
  });
  expect(confirmed.status).toBe(200);
  await expect.poll(async () => (await author.client.getProject(projectId)).roadmap!.version, { timeout: 60_000 }).toBeGreaterThan(roadmapVersion);
  return (await author.client.getProject(projectId)).roadmap!.proposal!.targets.find(({ id }) => id === 't1')!.revision;
}

async function getJson<T>(account: { cookie: string }, path: string): Promise<{ status: number; body: T }> {
  const response = await fetch(`${environment.baseUrl}${path}`, { headers: { cookie: account.cookie } });
  return { status: response.status, body: (response.headers.get('content-type')?.includes('json') ? await response.json() : await response.text()) as T };
}

const readingOf = async (projectId: string, from: number, to: number) => {
  const { status, body } = await getJson<Reading>(author, `/api/projects/${projectId}/progress-reading?from=${iso(from)}&to=${iso(to)}`);
  expect(status).toBe(200);
  return body;
};

const comparisonPath = (projectId: string, first: [number, number], second: [number, number], secondProjectId?: string) =>
  `/api/projects/${projectId}/progress-comparison?firstFrom=${iso(first[0])}&firstTo=${iso(first[1])}&secondFrom=${iso(second[0])}&secondTo=${iso(second[1])}${secondProjectId ? `&secondProjectId=${secondProjectId}` : ''}`;

const keysOf = (value: unknown): string[] => value && typeof value === 'object'
  ? Object.entries(value as Record<string, unknown>).flatMap(([key, inner]) => [key, ...keysOf(inner)]) : [];

async function openPage(options: { narrow?: boolean; cookie?: string } = {}): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    baseURL: environment.baseUrl!, forcedColors: 'active', reducedMotion: 'reduce',
    viewport: options.narrow ? { width: 360, height: 740 } : { width: 1280, height: 900 },
  });
  const [name, ...value] = (options.cookie ?? author.cookie).split('=');
  await context.addCookies([{ name: name!, value: value.join('='), url: environment.baseUrl! }]);
  const page = await context.newPage();
  // No meaning in colour or motion: colours flattened over the forced colours, animations off.
  page.on('load', () => { void page.addStyleTag({ content: '*{color:#000!important;background:#fff!important;border-color:#000!important;animation:none!important;transition:none!important}' }).catch(() => undefined); });
  return { context, page };
}

/** Tab only (from I20): focuses the element with this test id or fails after 400 presses. */
async function tabTo(page: Page, testId: string): Promise<void> {
  const key = await page.evaluate((id) => {
    const target = document.querySelector(`[data-testid="${id}"]`);
    const focused = document.activeElement;
    return target && focused && focused !== document.body && focused.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_PRECEDING ? 'Shift+Tab' : 'Tab';
  }, testId);
  const trail: string[] = [];
  for (let presses = 0; presses < 400; presses += 1) {
    await page.keyboard.press(key);
    const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.tagName ?? 'nessuno');
    if (focused === testId) return;
    if (trail.at(-1) !== focused) trail.push(focused);
  }
  throw new Error(`«${testId}» is not reachable with ${key}: ${trail.slice(-8).join(' → ')}.`);
}

/** Every interactive node of the accessibility tree inside `root` has a name and a `data-testid` (from I20). */
async function unnamedOrUntagged(page: Page): Promise<string[]> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { nodes } = await cdp.send('Accessibility.getFullAXTree') as { nodes: { role?: { value?: string }; name?: { value?: string }; ignored?: boolean; backendDOMNodeId?: number }[] };
    const problems: string[] = [];
    for (const node of nodes) {
      const role = node.role?.value ?? '';
      if (node.ignored || !INTERACTIVE_ROLES.has(role) || node.backendDOMNodeId === undefined) continue;
      const { node: element } = await cdp.send('DOM.describeNode', { backendNodeId: node.backendDOMNodeId }) as { node: { attributes?: string[]; localName: string } };
      const attributes = element.attributes ?? [];
      const testId = attributes[attributes.indexOf('data-testid') + 1];
      const name = node.name?.value?.trim() ?? '';
      if (!name || !attributes.includes('data-testid') || !testId) problems.push(`${role} <${element.localName}> «${name}» testid=${testId ?? '—'}`);
    }
    return problems;
  } finally {
    await cdp.detach();
  }
}

const horizontalOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

/** The rows of the first Markdown table under `heading` (or of the whole text): cells trimmed, separator rows dropped. */
function tableRows(markdown: string): string[][] {
  return markdown.split('\n').filter((line) => line.trim().startsWith('|') && !/^\|\s*:?-/.test(line.trim()))
    .map((line) => line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()));
}

function markdownFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => entry.isDirectory()
    ? markdownFiles(join(directory, entry.name)) : entry.name.endsWith('.md') ? [join(directory, entry.name)] : []);
}

describe('I24 acceptance: letture delle iterazioni confrontabili e descrittive, presentazione leggibile, prerequisiti di apertura dichiarati', () => {
  beforeAll(async () => {
    provider = createServer(providerHandler);
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    providerUrl = `http://127.0.0.1:${(provider.address() as import('node:net').AddressInfo).port}/v1`;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => new Date(nowMs) } });
    connect(author);
    await author.client.bootstrap({ code: await createBootstrapCode(environment), email: AUTHOR, password: PASSWORD, birthYear: 1985 });
    await author.client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer']] as const) {
      await author.client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await author.client.getProviderDisclosures()) await author.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    const self = (await author.client.listAccounts()).find((account) => account.email === AUTHOR)!;
    await author.client.updateAccount(self.accountId, { testerViewEnabled: true });
    await author.client.setTesterView({ active: true });
    await author.client.createAccount({ email: OTHER.email, password: OTHER.password, birthYear: 1992 });
    await signIn(other, OTHER.email, OTHER.password);
    await other.client.saveTelemetryPreferences({ account: { quality: false, content: false } });
    browser = await chromium.launch();
  }, 240_000);

  afterAll(async () => {
    await browser?.close();
    await environment?.close();
    if (provider?.listening) { provider.closeAllConnections(); const closed = once(provider, 'close'); provider.close(); await closed; }
  }, 60_000);

  it('due periodi separati da una patch: contesto conservato, differenze che limitano il confronto, lettura descrittiva, velocità e ricordo insieme, nessuna riscrittura retroattiva', async () => {
    itemType = 'completion';
    const projectId = await approvedProject('Join a confronto');
    await waitAdmitted(projectId, ['t1', 't1', 't2', 't2']);
    const firstFrom = now();
    // First period: t1 and t2 answered on day 0, t1 recalled on day 7.
    await answer(projectId, await administer(projectId, 't1'), 'completion');
    await answer(projectId, await administer(projectId, 't2'), 'completion');
    await advance(7 * DAY);
    await answer(projectId, await administer(projectId, 't1'), 'completion');
    const firstTo = now() + 60_000;
    const firstBefore = await readingOf(projectId, firstFrom, firstTo);

    // Patch on day 8; second period with multiple-choice items on t2 (a multiple-choice item is always level 1: E01 rules).
    await advance(DAY);
    const t1Revision = await patchRoadmap(projectId);
    expect(t1Revision).not.toBe('1');
    const secondFrom = now();
    itemType = 'multiple_choice';
    await waitAdmitted(projectId, ['t2'], 1);
    await advance(DAY);
    await answer(projectId, await administer(projectId, 't2', 1), 'multiple_choice');
    const secondTo = now() + 60_000;

    // The first period read after the patch keeps its own context and values: no retroactive change of definitions or denominators.
    const firstAfter = await readingOf(projectId, firstFrom, firstTo);
    expect(firstAfter.measures.map(({ id, version, value, denominator, sampleSize }) => ({ id, version, value, denominator, sampleSize })))
      .toEqual(firstBefore.measures.map(({ id, version, value, denominator, sampleSize }) => ({ id, version, value, denominator, sampleSize })));
    expect(firstAfter.measures.find(({ id }) => id === 'learned_targets')!.context.targetRevisions).toContainEqual({ targetId: 't1', revision: '1', requiredLevel: 2 });
    expect(firstAfter.retention.windows.map(({ status, denominator }) => ({ status, denominator })))
      .toEqual(firstBefore.retention.windows.map(({ status, denominator }) => ({ status, denominator })));

    // IPOTESI: API di confronto fra periodi, solo per il titolare (forma in testa alla bozza).
    const { status, body: comparison } = await getJson<Comparison>(author, comparisonPath(projectId, [firstFrom, firstTo], [secondFrom, secondTo]));
    expect(status).toBe(200);
    expect(comparison.first.period).toEqual({ from: iso(firstFrom), to: iso(firstTo) });
    expect(comparison.second.period).toEqual({ from: iso(secondFrom), to: iso(secondTo) });
    // The periods are told apart by the versions they read, from the kept context.
    expect(comparison.first.measures[0]!.context.roadmapVersions).not.toEqual(comparison.second.measures[0]!.context.roadmapVersions);
    const dimensions = comparison.comparability.differences.map(({ dimension }) => dimension);
    // IPOTESI: nomi delle dimensioni `revision`, `requiredLevel`, `perimeter`, `exerciseType`, `domain`.
    expect(dimensions).toEqual(expect.arrayContaining(['revision', 'requiredLevel', 'perimeter', 'exerciseType']));
    expect(dimensions).not.toContain('domain');
    expect(comparison.comparability.directlyComparable).toBe(false);
    const revision = comparison.comparability.differences.find(({ dimension }) => dimension === 'revision')!;
    expect(revision.first.join(' ')).toContain('t1');
    expect(revision.second.join(' ')).toContain(t1Revision);
    expect(comparison.comparability.differences.find(({ dimension }) => dimension === 'requiredLevel')!.second.join(' ')).toContain('3');
    expect(comparison.comparability.differences.find(({ dimension }) => dimension === 'perimeter')!.second.join(' ')).toContain('n1');
    expect(comparison.comparability.differences.find(({ dimension }) => dimension === 'exerciseType')!.second).toContain('multiple_choice');
    for (const difference of comparison.comparability.differences) expect(difference.text).toMatch(/\p{L}{4,}/u);

    // Descriptive, never causal nor a certification; speed and recall are read together in each period.
    expect(comparison.interpretation).toMatch(/descrittiv/i);
    expect(comparison.interpretation).toMatch(/non (è|sono|dimostra|costituisce|costituiscono)[^.]*(caus|certific)/i);
    // IPOTESI: nessuna chiave di «effetto», «miglioramento», «significatività» o «certificazione» nella risposta.
    expect(keysOf(comparison).filter((key) => /effect|improv|significan|certif|causal/i.test(key))).toEqual([]);
    for (const period of [comparison.first, comparison.second]) {
      // IPOTESI: `readTogether` porta velocità e ricordo dello stesso periodo affiancati.
      expect(period.readTogether.velocity).toBeDefined();
      expect(period.readTogether.recall).toBeDefined();
    }
    expect(comparison.first.retention.windows.find(({ days }) => days === 7)!.status).toBe('assessable');

    // Two projects of different domains: the domain is a declared difference.
    itemType = 'completion';
    const otherDomain = await approvedProject('Statistica di base');
    const crossed = await getJson<Comparison>(author, comparisonPath(projectId, [firstFrom, firstTo], [secondFrom, secondTo], otherDomain));
    expect(crossed.status).toBe(200);
    expect(crossed.body.comparability.differences.map(({ dimension }) => dimension)).toContain('domain');
    expect(crossed.body.comparability.directlyComparable).toBe(false);

    // A personal comparison is the owner's only.
    expect([403, 404]).toContain((await getJson(other, comparisonPath(projectId, [firstFrom, firstTo], [secondFrom, secondTo]))).status);
    expect([403, 404]).toContain((await getJson(author, comparisonPath(projectId, [firstFrom, firstTo], [secondFrom, secondTo], (await other.client.createProject({ commandId: newCommandId(), topic: 'Di Bruno', goal: { expectedKnowledge: 'X', expectedCapabilities: 'Y' } })).projectId))).status);

    // Without data in a period there is nothing to read but «non valutabile»: no zero rate, no invented history.
    // IPOTESI: un periodo precedente al progetto si legge (200) con misure vuote, non come errore.
    const empty = await readingOf(projectId, firstFrom - 60 * DAY, firstFrom - 30 * DAY);
    expect(empty.retention.windows.every(({ status }) => status === 'not_assessable')).toBe(true);
    expect(empty.measures.every(({ sampleSize }) => sampleSize === 0)).toBe(true);
    expect(empty.measures.map(({ id, version }) => `${id}:${version}`)).toEqual(firstBefore.measures.map(({ id, version }) => `${id}:${version}`));
  }, 1_200_000);

  it('presentazione scelta sui dati reali, in parole, con la tastiera e su schermo stretto: milestone dopo patch, ricordo e stima FSRS, finestre vuote, denominatori, prior, ricalcoli, guasti senza voto, costi non noti, confronto fra periodi', async () => {
    // Locator assertions (`toBeVisible`, `toContainText`, …) are Playwright's: its `expect` also has the generic matchers used here.
    const expect = browserExpect;
    itemType = 'completion';
    const projectId = await approvedProject('Lettura nel browser');
    await waitAdmitted(projectId, ['t1']);
    const from = now();
    const exerciseId = await administer(projectId, 't1');
    await answer(projectId, exerciseId, 'completion');
    // A contestation after the evaluation: the Elo update is recalculated, the learned milestone stays in the history.
    const contested = await fetch(`${environment.baseUrl}/api/projects/${projectId}/commands/contest_evaluation`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: author.cookie }, body: JSON.stringify({ commandId: newCommandId(), exerciseId }),
    });
    expect(contested.status).toBeLessThan(300);
    await advance(DAY);
    const t1Revision = await patchRoadmap(projectId);
    const to = now() + 60_000;
    const reading = await readingOf(projectId, from, to);
    const { context, page } = await openPage({ narrow: true });
    try {
      await page.goto(`/#project-${projectId}`);
      const panel = page.getByTestId(`progress-reading-${projectId}`);
      await expect(panel).toBeVisible({ timeout: 30_000 });
      await expect(panel).toHaveAccessibleName('Lettura personale per Lettura nel browser');

      // Milestones after a patch: current coverage on the new revision, the historical milestone still listed.
      const mastery = panel.getByRole('list', { name: 'Padronanza corrente' });
      // IPOTESI: dopo la patch t1 (nuova revisione) è «da riconfermare» o «in corso», mai «padroneggiato».
      await expect(mastery.getByRole('listitem').filter({ hasText: `Target t1, revisione ${t1Revision}` })).toHaveText(/da riconfermare|in corso/);
      if (reading.history.targets.some(({ targetId }) => targetId === 't1')) {
        await expect(panel.getByRole('list', { name: 'Target appresi per la prima volta' })).toContainText('t1');
      }
      // Observed recall apart from the FSRS estimate.
      await expect(panel.getByRole('heading', { name: 'Ricordo osservato' })).toBeVisible();
      await expect(panel.getByRole('heading', { name: 'Stima FSRS' })).toBeVisible();
      await expect(panel.getByText('È una stima del modello di memoria, non un ricordo osservato.')).toBeVisible();
      // Empty windows in words, never zero.
      for (const days of [7, 30]) await expect(panel.getByTestId(`retention-${days}`)).toContainText('non valutabile, né zero né superata');
      // Every measure with its denominator and its unmeasured cases.
      for (const measure of reading.measures) {
        await expect(panel.getByTestId(`measure-${measure.id}`)).toContainText(` su ${measure.denominator.value} (`);
        await expect(panel.getByTestId(`measure-${measure.id}`)).toContainText('Casi non misurati:');
      }
      // A technical failure without a vote and costs not known stay words, never zero.
      await expect(page.getByTestId(`personal-dashboard-${projectId}`)).toContainText(/Guasti tecnici senza voto: \d+/);
      await expect(page.getByTestId(`costs-${projectId}`)).toContainText(/non disponibile|non noto/);
      await expect(page.getByTestId(`costs-${projectId}`)).toContainText(/senza costo noto/);
      // Reserved diagnostics: a prior without observations and a recalculation, in words.
      const elo = page.getByTestId(`tester-elo-${projectId}`);
      // IPOTESI: il target mai somministrato è elencato con la stima iniziale.
      await expect(elo.getByRole('table', { name: 'Rating per target e livello' })).toContainText('stima iniziale (prior)');
      // IPOTESI: la contestazione produce un aggiornamento «ricalcolato» distinto dalla prova originale.
      await expect(elo.getByTestId(`tester-elo-administration-${exerciseId}`)).toContainText('ricalcolato');

      // Comparison of two periods from the keyboard, on the narrow screen.
      // IPOTESI: regione «Confronto fra periodi» con quattro date (`progress-comparison-<campo>-<id>`) e «Confronta».
      // Every project of the dashboard has its own comparison: the region is named after the project, like the reading it belongs to.
      const comparison = page.getByRole('region', { name: 'Confronto fra periodi per Lettura nel browser' });
      for (const [field, value] of [['first-from', from], ['first-to', from + DAY / 2], ['second-from', from + DAY / 2], ['second-to', to]] as const) {
        await tabTo(page, `progress-comparison-${field}-${projectId}`);
        await page.keyboard.press('Control+A');
        await page.keyboard.type(iso(value).slice(0, 10));
      }
      await tabTo(page, `progress-compare-${projectId}`);
      await expect(page.getByTestId(`progress-compare-${projectId}`)).toHaveAccessibleName('Confronta');
      await page.keyboard.press('Enter');
      const differences = comparison.getByRole('list', { name: 'Differenze che limitano il confronto' });
      await expect(differences.getByRole('listitem').filter({ hasText: /revisione/i })).toHaveCount(1, { timeout: 30_000 });
      await expect(differences.getByRole('listitem').filter({ hasText: /livello/i })).toHaveCount(1);
      await expect(differences.getByRole('listitem').filter({ hasText: /perimetro/i })).toHaveCount(1);
      await expect(comparison).toContainText(/descrittiv/i);
      await expect(comparison).toContainText(/non (è|dimostra|costituisce)[^.]*(caus|certific)/i);
      // IPOTESI: per ogni periodo una frase legge insieme velocità e ricordo.
      await expect(comparison.getByRole('listitem').filter({ hasText: /velocità/i }).filter({ hasText: /ricord/i })).toHaveCount(2);
      // A status in words announces the result.
      await expect(comparison.getByRole('status')).toHaveText(/\p{L}{4,}/u);

      // IPOTESI: nome accessibile e `data-testid` su ogni nodo interattivo; nessuno scorrimento orizzontale della pagina a 360 px.
      expect(await unnamedOrUntagged(page)).toEqual([]);
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
      // Words, not colours: the measures and windows still read as sentences with colours flattened.
      for (const text of await panel.getByRole('listitem').allTextContents()) expect(text.trim()).toMatch(/\p{L}{3,}/u);
      // Reading the page records nothing: the reading is the same afterwards.
      expect((await readingOf(projectId, from, to)).measures).toEqual(reading.measures);
    } finally {
      await context.close();
    }
  }, 900_000);

  it('prerequisiti di apertura con stato ed evidenze, mai abilitati da una soglia; ciclo e presentazione documentati; nessuna conformità o efficacia universale; prova con screen reader registrata', async () => {
    const expect = browserExpect;
    // IPOTESI: fonte unica dei prerequisiti in `docs/opening-prerequisites.md`, tabella Prerequisito | Stato | Evidenze | Verifica.
    expect(existsSync('docs/opening-prerequisites.md')).toBe(true);
    const document = readFileSync('docs/opening-prerequisites.md', 'utf8');
    const rows = tableRows(document).slice(1);
    const declared: { name: string; state: string; evidence: string; verification: string }[] = [];
    for (const [name, patterns] of PREREQUISITES) {
      const row = rows.find((cells) => patterns.every((pattern) => pattern.test(cells[0] ?? '')));
      expect(row, `prerequisito «${name}»`).toBeDefined();
      // IPOTESI: stati «non verificato» | «in verifica» | «verificato».
      expect(STATES).toContain(row![1]!.toLowerCase());
      declared.push({ name, state: row![1]!.toLowerCase(), evidence: row![2] ?? '', verification: row![3] ?? '' });
    }
    // Unverified prerequisites stay so: material in «Evidenze» is never a verification. A «verificato» needs, in the «Verifica» column,
    // the date, who verified and a file under `docs/evidence/` that exists; citing only material keeps it «non verificato».
    expect(tableRows(document)[0]).toEqual(['Prerequisito', 'Stato', 'Evidenze', 'Verifica']);
    for (const { name, state, evidence, verification } of declared) {
      const missing = !evidence || /^(—|-|nessuna)$/i.test(evidence);
      if (missing) expect(state, `prerequisito «${name}» senza evidenze`).toBe('non verificato');
      if (state === 'verificato') {
        const record = /^(\d{4}-\d{2}-\d{2}),\s*([^,]+?),\s*`?(docs\/evidence\/[^\s`]+)`?$/.exec(verification);
        expect(record, `verifica di «${name}»`).not.toBeNull();
        expect(existsSync(record![3]!)).toBe(true);
      }
    }
    // No metric threshold opens anything by itself.
    expect(document).toMatch(/nessuna soglia[^.]*(abilit|apr)/i);

    // The same list, read-only and visible to the author on the admin page, without any management control.
    const { context, page } = await openPage();
    try {
      await page.goto('/admin');
      // IPOTESI: regione «Prerequisiti di apertura» nella pagina /admin, una voce per prerequisito con lo stato in parole.
      const region = page.getByRole('region', { name: 'Prerequisiti di apertura' });
      await expect(region).toBeVisible({ timeout: 30_000 });
      const items = region.getByRole('listitem');
      await expect(items).toHaveCount(PREREQUISITES.length);
      for (const { state } of declared) await expect(items.filter({ hasText: new RegExp(`\\b${state}\\b`, 'i') }).first()).toBeVisible();
      // IPOTESI: identificativo stabile della regione `opening-prerequisites`.
      await expect(region).toHaveAttribute('data-testid', 'opening-prerequisites');
      // Not a management system: nothing to edit, tick or submit.
      await expect(region.locator('input, select, textarea, button, form')).toHaveCount(0);
      await expect(region).toContainText(/nessuna soglia/i);
      // IPOTESI: nome accessibile e `data-testid` su ogni nodo interattivo della pagina.
      expect(await unnamedOrUntagged(page)).toEqual([]);
    } finally {
      await context.close();
    }
    // Another learner never sees it.
    const learner = await openPage({ cookie: other.cookie });
    try {
      await learner.page.goto('/');
      await expect(learner.page.getByRole('heading').first()).toBeVisible({ timeout: 30_000 });
      await expect(learner.page.getByRole('region', { name: 'Prerequisiti di apertura' })).toHaveCount(0);
    } finally {
      await learner.context.close();
    }
    // The operational status of the instance (F25) is not an opening switch.
    const status = await getJson<Record<string, unknown>>(author, '/api/admin/status');
    expect(status.status).toBe(200);
    // IPOTESI: nessun campo dello stato operativo dichiara l'apertura consentita.
    expect(keysOf(status.body).filter((key) => /open(ing)?(Allowed|Enabled|Ready)|apertura/i.test(key))).toEqual([]);

    // IPOTESI: il ciclo e la presentazione scelta stanno in `docs/iteration.md`.
    const iteration = readFileSync('docs/iteration.md', 'utf8');
    const cycle = /## Ciclo di iterazione\n([\s\S]*?)(?=\n## |$)/.exec(iteration)?.[1] ?? '';
    for (const step of [/osservazion[^.]*casi/i, /modifica versionata/i, /nuova verifica/i]) expect(cycle).toMatch(step);
    expect(cycle).toMatch(/senza dati[^.]*osserva/i);
    expect(cycle).toMatch(/(non si (modificano|cambiano)|mai)[^.]*retroattiv[^.]*|retroattiv[^.]*(rubric|denominator)/i);
    expect(cycle).toMatch(/rubric/i);
    expect(cycle).toMatch(/denominator/i);
    // The presentation is a proposal until the author chooses it on his own data: the document must not read as his decision.
    const presentation = /## Presentazione PROPOSTA, non ancora scelta con l’autore\n([\s\S]*?)(?=\n## |$)/.exec(iteration)?.[1] ?? '';
    expect(presentation).toMatch(/non è ancora scelta con l’autore/);
    expect(presentation).toMatch(/\b20\d\d-\d\d-\d\d\b/);
    for (const item of [/milestone/i, /patch/i, /ricordo osservato/i, /FSRS/, /finestr/i, /denominator/i, /prior/i, /ricalcol/i, /guast/i, /cost/i]) expect(presentation).toMatch(item);
    expect(presentation).toMatch(/descrittiv/i);

    // No ticket or document declares compliance or universal efficacy.
    // IPOTESI: le affermazioni vietate sono riconoscibili da queste frasi (le negazioni restano ammesse).
    const claims = /\b(è|sono|risulta|risultano|siamo) (pienamente )?conform[ei]\b|\bgarantisce (la )?conformità\b|\befficacia universale (è|risulta) (dimostrata|provata)\b|\bè efficace per (tutti|chiunque)\b/i;
    const offenders = [...markdownFiles('docs'), ...markdownFiles('.scratch')].filter((file) => claims.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);

    // IPOTESI: la prova con screen reader reale è registrata in `docs/accessibility.md`, «## Prova con screen reader».
    const accessibility = readFileSync('docs/accessibility.md', 'utf8');
    const record = /## Prova con screen reader\n([\s\S]*?)(?=\n## |$)/.exec(accessibility)?.[1] ?? '';
    expect(record).toMatch(/\b(NVDA|VoiceOver|Orca|JAWS|TalkBack)\b/);
    expect(record).toMatch(/\b(Firefox|Chrom(e|ium)|Safari|Edge)\b/);
    expect(record).toMatch(/\b20\d\d-\d\d-\d\d\b/);
    for (const surface of [/lettura personale/i, /confronto/i, /prerequisit/i]) expect(record).toMatch(surface);
    expect(record).toMatch(/esito/i);
  }, 300_000);
});
