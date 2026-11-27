// File: tests/I20-acceptance.test.ts
// Acceptance test scritto PRIMA dell'implementazione di I20, solo dal ticket e dalla spec Iterazione; l'implementer può adattarlo
// annotando le modifiche in decisions/I20.md, senza indebolirlo.
//
// Reali (integration/mvp): vista tester abilitata dall'amministratore e accesa dal titolare (`tester-view-panel`, `tester-view-toggle`);
// SSE del progetto con `resync` (`cursor_expired` quando l'indice di consegna non ha più il cursore); rifiuto di quota (429
// `insufficient_quota`) e tetto di silenzio (`modelSilenceMs`) come in I12; esercizio aperto con «Riprova» (`exercise-retry`);
// importazione `local:` (G05/G07) nella sezione Repository della dashboard (`/#repository-<id>`, I20: la pagina `/projects/:id/repository`
// è il visore dei file con `?path=`, non la schermata dell'importazione) e allegati (G13/G16) nella vista «Allegati» dello studio.
// Interfaccia ipotizzata (adattare senza indebolire i comportamenti verificati; nessuna API nuova per agenti, tutto dalla pagina):
// - in ogni schermata integrata («Oggi» `/`, studio `/#project-<id>`, Repository) con la vista accesa: region «Diagnostica della
//   schermata» (`qa-panel`) con `qa-value-<campo>` per screen, phase, activationVersion, roadmapVersion, seq, asOfSeq e per gli ID
//   (projectId, sessionId, exerciseId, evidenceId, workId, evaluationRunId, providerAttemptId, commandId); un valore assente si legge
//   «non applicabile» se la schermata non ha quell'oggetto, «mancante» se dovrebbe esserci e non c'è; ogni ID ha il pulsante
//   «Copia <campo>» (`qa-copy-<campo>`) che lo scrive negli appunti;
// - region «Registro eventi» (`qa-event-log`), voci `qa-log-entry` con `data-kind` fra command, receipt, sse, resync, job, invocation,
//   silence_cap, quota e testo in parole con gli ID di correlazione (commandId, seq, workId, evaluationRunId, providerAttemptId) e lo
//   stato HTTP delle ricevute;
// - console del browser: una riga `console.info` per voce del registro, JSON `{ "mentat": "qa", kind, ...ID di correlazione }`;
// - nulla di tutto ciò con la vista spenta, per un altro account o per l'amministratore; mai segreti, soluzioni o criteri prima della
//   risposta, in pannello, registro e console;
// - ogni elemento interattivo delle schermate integrate ha nome accessibile e `data-testid`.
// Il test cancella le righe di `project_event_deliveries` del progetto per simulare la scadenza dell'indice di consegna (7 giorni sul
// `now()` del database, non sull'orologio iniettato): è l'unico intervento diretto sul database.
// Fuori da questo file: la verifica con uno screen reader reale (NVDA o VoiceOver) sulle stesse schermate, in decisions/I20.md.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Account = { email: string; username: string; password: string; cookie: string; client: MentatClient; accountId: string };
type ConsoleRecord = { mentat: 'qa'; kind: string } & Record<string, unknown>;
type TutorStep = { kind: 'silent' } | { kind: 'call'; name: string; args: object };

const SECRET_ANSWER = 'rispostaRiservata_i20';
const SECRET_CRITERION = 'criterioRiservato_i20';
const LEARNER_ANSWER = 'La chiave del cliente è una sola';
const REPOSITORY_CODE = 'const codiceRiservato_i20 = 1;';
const NOTE = '# Appunti i20\nIl cliente è uno.\n';
const INTERACTIVE_ROLES = new Set(['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'listbox', 'menuitem', 'tab', 'switch', 'slider', 'spinbutton', 'searchbox']);
const performanceId = crypto.randomUUID();

let environment: TestEnvironment;
let providerUrl = '';
let fixtureDirectory = '';
let browser: Browser;
const tutorSteps: TutorStep[] = [];
const reviewerSteps: ('quota' | 'verdict')[] = [];
const previousRepositoryRoot = process.env.MENTAT_REPOSITORY_ROOT;
const admin: Account = { email: 'i20-admin@example.test', username: 'i20admin', password: 'a-long-i20-admin-password', cookie: '', client: undefined as unknown as MentatClient, accountId: '' };
const ada: Account = { email: 'i20-ada@example.test', username: 'i20ada', password: 'a-long-i20-ada-password', cookie: '', client: undefined as unknown as MentatClient, accountId: '' };
const bruno: Account = { email: 'i20-bruno@example.test', username: 'i20bruno', password: 'a-long-i20-bruno-password', cookie: '', client: undefined as unknown as MentatClient, accountId: '' };

function connect(account: Account): void {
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

function streamCall(response: ServerResponse, model: string, name: string, args: unknown): void {
  const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'i20', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, null));
  response.write(chunk({}, 'tool_calls'));
  response.end('data: [DONE]\n\n');
}

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
    const tool = input.tools[0]!.function.name;
    const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
    const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
    if (input.model === 'tutor') {
      const step = tutorSteps.shift() ?? { kind: 'call', name: 'ask', args: { conceptId: 'joins', intent: 'Ragionare', presentation: { message: 'Come procedi?' }, response: { kind: 'free_text' } } };
      if (step.kind === 'silent') { response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' }); response.flushHeaders(); }
      else streamCall(response, input.model, step.name, step.args);
    } else if (input.model === 'reviewer') {
      if ((reviewerSteps.shift() ?? 'verdict') === 'quota') response.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }));
      else streamCall(response, input.model, tool, { criteria: [{ id: 'c1', met: true, quote: 'chiave del cliente' }, { id: 'c2', met: true, quote: 'una sola' }], misconceptions: [], flags: [] });
    } else if (tool === 'propose_roadmap') {
      streamCall(response, input.model, tool, {
        version: '1',
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }, { id: 't2', conceptId: 'subquery', revision: '1', statement: 'Spiegare una subquery', requiredLevel: 2 }],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery'] }],
      });
    } else if (tool === 'submit_exercise_draft') {
      streamCall(response, input.model, tool, { item: {
        itemId: (JSON.parse(text) as { itemId: string }).itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
        level: 2, type: 'open_short', prompt: 'Perché un ordine ha un solo cliente?', referenceAnswer: SECRET_ANSWER,
        evaluation: { criteria: [{ id: 'c1', text: `Parla della chiave ${SECRET_CRITERION}`, measurement: 'recall' }, { id: 'c2', text: 'Dice che il cliente è uno solo', measurement: 'recall' }] },
        estimatedDurationSeconds: 60, version: 1, status: 'draft',
      } });
    } else if (tool === 'submit_exercise_decision') {
      streamCall(response, input.model, tool, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(text) as { draft?: object }).draft });
    } else if (tool === 'submit_solver_feedback') {
      streamCall(response, input.model, tool, { answer: 'La chiave del cliente.', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
    } else {
      response.writeHead(500).end();
    }
  });
});

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

/** An approved project with an imported local repository, an attachment and admitted items, as the API leaves it. */
async function studyProject(account: Account, topic: string): Promise<{ projectId: string; sessionId: string; importWorkId: string }> {
  const { client } = account;
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  const importWorkId = (await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo' })).workId!;
  await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version! });
  const receipt = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.find((entry) => entry.workId === receipt.workId)?.status, { timeout: 90_000 }).toBe('admitted');
  const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Ecco i miei appunti', attachments: [{ name: 'appunti.md', contentBase64: Buffer.from(NOTE).toString('base64') }] });
  await expect.poll(async () => (await client.getProject(projectId)).attachments?.length ?? 0, { timeout: 30_000 }).toBe(1);
  // The notes message starts the Tutor's first turn: the project is handed over once it is over.
  await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
  return { projectId, sessionId, importWorkId };
}

async function openPage(account: Account): Promise<{ context: BrowserContext; page: Page; records: ConsoleRecord[]; consoleText: string[] }> {
  const context = await browser.newContext({ baseURL: environment.baseUrl! });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: environment.baseUrl! });
  const [name, ...value] = account.cookie.split('=');
  await context.addCookies([{ name: name!, value: value.join('='), url: environment.baseUrl! }]);
  const page = await context.newPage();
  const records: ConsoleRecord[] = [];
  const consoleText: string[] = [];
  page.on('console', (message) => {
    consoleText.push(message.text());
    try {
      const parsed = JSON.parse(message.text()) as ConsoleRecord;
      if (parsed?.mentat === 'qa') records.push(parsed);
    } catch { /* not a structured line */ }
  });
  return { context, page, records, consoleText };
}

/**
 * Tab only, as a keyboard user: focuses the element with this test id or fails after 400 presses. A target before the focused element is
 * reached with Shift+Tab: in headless Chromium 400 Tab presses from the study view never came back to the panel above it (I20 run 3).
 */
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

/** Every interactive node of the accessibility tree has a name, and its DOM element a `data-testid`. */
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

const value = (page: Page, field: string) => page.getByTestId('qa-panel').getByTestId(`qa-value-${field}`);
const logEntries = (page: Page, kind?: string) => page.getByTestId('qa-event-log').locator(kind ? `[data-testid="qa-log-entry"][data-kind="${kind}"]` : '[data-testid="qa-log-entry"]');
const logText = async (page: Page, kind: string) => (await logEntries(page, kind).allTextContents()).join('\n');

describe('I20 acceptance: pannelli QA correlabili, registro eventi in tempo reale e semantica stabile nelle schermate esistenti', () => {
  beforeAll(async () => {
    fixtureDirectory = mkdtempSync(join(tmpdir(), 'mentat-i20-'));
    for (const username of [ada.username, bruno.username]) {
      const folder = join(fixtureDirectory, 'local', username, 'repo');
      mkdirSync(folder, { recursive: true });
      for (const args of [['init', '-b', 'main'], ['config', 'user.email', 'fixture@example.test'], ['config', 'user.name', 'Fixture']]) execFileSync('git', args, { cwd: folder, stdio: 'ignore' });
      writeFileSync(join(folder, 'query.ts'), `${REPOSITORY_CODE}\n`);
      execFileSync('git', ['add', '.'], { cwd: folder, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'fixture'], { cwd: folder, stdio: 'ignore' });
    }
    process.env.MENTAT_REPOSITORY_ROOT = join(fixtureDirectory, 'local');
    providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true, limits: { modelSilenceMs: 1_500 } });
    connect(admin);
    await admin.client.bootstrap({ code: await createBootstrapCode(environment), email: admin.email, username: admin.username, password: admin.password, birthYear: 1980 });
    await admin.client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
      await admin.client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const learner of [ada, bruno]) {
      learner.accountId = (await admin.client.createAccount({ email: learner.email, username: learner.username, password: learner.password, birthYear: 1994 })).accountId;
      connect(learner);
      await learner.client.login({ identifier: learner.username, password: learner.password });
      for (const disclosure of await learner.client.getProviderDisclosures()) await learner.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
      await learner.client.saveTelemetryPreferences({ account: { quality: false, content: false } });
      await admin.client.updateAccount(learner.accountId, { testerViewEnabled: true });
      await learner.client.setTesterView({ active: true });
    }
    browser = await chromium.launch();
  }, 240_000);

  afterAll(async () => {
    await browser?.close();
    await environment?.close();
    if (previousRepositoryRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT;
    else process.env.MENTAT_REPOSITORY_ROOT = previousRepositoryRoot;
    if (provider.listening) { provider.closeAllConnections(); const closed = once(provider, 'close'); provider.close(); await closed; }
    if (fixtureDirectory) rmSync(fixtureDirectory, { recursive: true, force: true });
  }, 60_000);

  it('pannello, ID copiabili e registro correlano comandi, ricevute, SSE, resync, lavori, invocazioni, quota e silenzio, con la tastiera e senza soluzioni in anticipo', async () => {
    const { projectId, sessionId, importWorkId } = await studyProject(ada, 'Join di Ada');
    const { context, page, records, consoleText } = await openPage(ada);
    try {
      // «Oggi»: no project object on this screen; the fields that do not apply say so.
      await page.goto('/');
      const panel = page.getByTestId('qa-panel');
      await expect.poll(() => panel.isVisible(), { timeout: 30_000 }).toBe(true);
      expect(await value(page, 'screen').textContent()).toMatch(/Oggi/);
      for (const field of ['exerciseId', 'evidenceId', 'evaluationRunId', 'providerAttemptId']) expect(await value(page, field).textContent()).toMatch(/non applicabile/);
      expect(await unnamedOrUntagged(page)).toEqual([]);

      // Study screen: the Tutor proposes the exercise; phase, versions, sequence and asOfSeq match the facts.
      // The notes message already started the conversation (a second `start_tutor` is refused): a message gets the exercise.
      tutorSteps.push({ kind: 'call', name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 2, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
      await ada.client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Proponimi una prova' });
      await expect.poll(async () => (await ada.client.getProject(projectId)).exercises?.length ?? 0, { timeout: 60_000 }).toBeGreaterThan(0);
      const exerciseId = (await ada.client.getProject(projectId)).exercises![0]!.exerciseId;
      // The study opens from «Oggi» itself (no hash: the screen comes from the open study, not from the address), with its «Apri
      // conversazione», by keyboard. The proposed exercise awaits the answer, so the conversation shows its answer field, not «Messaggio al
      // Tutor» (hidden while an exercise blocks). Ada's first study session asks the «se… allora» plan once (V10): «Non ora», by keyboard.
      await tabTo(page, `roadmap-open-conversation-${projectId}`);
      await page.keyboard.press('Enter');
      await expect.poll(() => page.getByTestId('exercise-open-answer').isVisible(), { timeout: 30_000 }).toBe(true);
      await expect.poll(() => page.getByTestId('return-plan-decline').isVisible(), { timeout: 30_000 }).toBe(true);
      await tabTo(page, 'return-plan-decline');
      await page.keyboard.press('Enter');
      await expect.poll(() => page.getByTestId('return-plan-decline').count(), { timeout: 30_000 }).toBe(0);
      // The study is a modal dialog: the panel and the log are inside it, visible, and only once on the page.
      await expect.poll(() => panel.isVisible(), { timeout: 30_000 }).toBe(true);
      expect(await page.locator('dialog[open] [data-testid="qa-panel"]').count()).toBe(1);
      expect(await page.locator('dialog[open] [data-testid="qa-event-log"]').count()).toBe(1);
      expect(await page.getByTestId('qa-panel').count()).toBe(1);
      await expect.poll(() => value(page, 'exerciseId').textContent(), { timeout: 30_000 }).toContain(exerciseId);
      expect(await value(page, 'exerciseId').isVisible()).toBe(true);
      const snapshot = await ada.client.getProject(projectId);
      expect(await value(page, 'screen').textContent()).toMatch(/Studio/);
      expect(await value(page, 'projectId').textContent()).toContain(projectId);
      expect(await value(page, 'sessionId').textContent()).toContain(sessionId);
      expect(await value(page, 'phase').textContent()).toContain('awaiting_answer');
      expect(await value(page, 'activationVersion').textContent()).toContain(String(snapshot.focus.activationVersion));
      expect(await value(page, 'roadmapVersion').textContent()).toContain(String(snapshot.roadmap!.version));
      // Background preparations keep adding facts after `snapshot`: the panel follows them, so it is compared with the snapshot of the moment.
      await expect.poll(async () => (await value(page, 'asOfSeq').textContent())?.includes(String((await ada.client.getProject(projectId)).asOfSeq)), { timeout: 30_000 }).toBe(true);
      expect(await value(page, 'seq').textContent()).toMatch(/\d+/);
      expect(await value(page, 'evidenceId').textContent()).toMatch(/non applicabile/);
      // Copied with the keyboard while the study is open.
      await tabTo(page, 'qa-copy-exerciseId');
      await page.keyboard.press('Enter');
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(exerciseId);
      await expect.poll(() => page.getByTestId('qa-copy-status').textContent()).toMatch(/exerciseId copiato/);
      expect(await panel.getByRole('button', { name: 'Copia exerciseId' }).count()).toBe(1);
      expect(await unnamedOrUntagged(page)).toEqual([]);

      // Nothing of the solution or the criteria anywhere before the answer.
      const beforeAnswer = [await panel.textContent(), await page.getByTestId('qa-event-log').textContent(), consoleText.join('\n')].join('\n');
      expect(beforeAnswer).not.toContain(SECRET_ANSWER);
      expect(beforeAnswer).not.toContain(SECRET_CRITERION);

      // The answer by keyboard; the Reviewer first refuses for quota.
      reviewerSteps.push('quota');
      await tabTo(page, 'exercise-open-answer');
      await page.keyboard.type(LEARNER_ANSWER);
      await tabTo(page, 'exercise-submit');
      await page.keyboard.press('Enter');
      await tabTo(page, 'exercise-difficulty-easy');
      await page.keyboard.press('Enter');
      await expect.poll(() => logText(page, 'quota'), { timeout: 60_000 }).toMatch(/quota/i);
      // The evaluation ran without evidence: missing, not «not applicable».
      expect(await value(page, 'evidenceId').textContent()).toMatch(/mancante/);
      await tabTo(page, 'exercise-retry');
      await page.keyboard.press('Enter');
      await expect.poll(async () => (await ada.client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
      const evaluated = await ada.client.getExercise(projectId, exerciseId);
      if (evaluated.phase !== 'evaluated') throw new Error('Not evaluated.');
      await expect.poll(() => value(page, 'evidenceId').textContent(), { timeout: 30_000 }).toContain(evaluated.evidence.evidenceId);
      const operations = await ada.client.getTesterOperations(projectId);
      const administration = operations.administrations.find((entry) => entry.exerciseId === exerciseId)!;
      const runIds = administration.cycles.map(({ cycleId }) => cycleId);
      const attemptIds = administration.cycles.flatMap(({ invocations }) => invocations.map(({ providerAttemptId }) => providerAttemptId));
      expect(runIds.length).toBe(2);
      // The page reads the operations again shortly after the facts: the values and entries that come from them are awaited.
      for (const field of ['evaluationRunId', 'providerAttemptId', 'workId', 'commandId']) await expect.poll(() => value(page, field).textContent(), { timeout: 30_000 }).not.toMatch(/non applicabile|mancante/);

      // The log correlates the command, its receipt, the facts it caused, the jobs and the invocations.
      const commands = await logText(page, 'command');
      const receipts = await logText(page, 'receipt');
      const submitCommand = records.find((record) => record.kind === 'command' && record.command === 'submit_exercise_answer');
      expect(submitCommand).toMatchObject({ commandId: expect.any(String) });
      const commandId = submitCommand!.commandId as string;
      expect(commands).toContain(commandId);
      expect(receipts).toMatch(new RegExp(`${commandId}[\\s\\S]*\\b202\\b|\\b202\\b[\\s\\S]*${commandId}`));
      expect(await logText(page, 'sse')).toContain(commandId);
      // The evaluation's job (the exercise's `workId`) is in the log as a job execution, not just any identifier.
      await expect.poll(() => logText(page, 'job'), { timeout: 30_000 }).toMatch(new RegExp(`Lavoro exercise_evaluation ${evaluated.workId}`));
      for (const runId of runIds) await expect.poll(async () => await logText(page, 'invocation') + await logText(page, 'job'), { timeout: 30_000 }).toContain(runId);
      for (const attemptId of attemptIds) await expect.poll(async () => await logText(page, 'invocation') + await logText(page, 'quota'), { timeout: 30_000 }).toContain(attemptId);
      expect(await logText(page, 'quota')).toMatch(/non eseguit/i);

      // A stale command (409), then a reconnection that the server can no longer resume: `resync`.
      await context.setOffline(true);
      await page.route('**/api/projects/*/events**', (route) => route.abort());
      await context.setOffline(false);
      // Neither offline emulation nor a route closes the stream already open (I20 run 7: `session_switched` still arrived and the composer
      // turned read-only): the page is loaded again behind the route, so its stream never connects; the study reopens by keyboard.
      await page.reload();
      await expect.poll(() => page.getByTestId(`roadmap-open-conversation-${projectId}`).isVisible(), { timeout: 30_000 }).toBe(true);
      await tabTo(page, `roadmap-open-conversation-${projectId}`);
      await page.keyboard.press('Enter');
      await expect.poll(() => page.getByLabel('Messaggio al Tutor').isEnabled(), { timeout: 30_000 }).toBe(true);
      const version = (await ada.client.getProject(projectId)).focus.activationVersion;
      await ada.client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: version, nodeId: 'subquery' });
      const database = createDatabase(environment.databaseUrl, 1);
      try {
        await database.pool.query('DELETE FROM project_event_deliveries WHERE project_id = $1', [projectId]);
      } finally {
        await database.pool.end();
      }
      await page.getByLabel('Messaggio al Tutor').fill('Messaggio con la versione vecchia');
      await page.getByRole('button', { name: 'Invia', exact: true }).press('Enter');
      await expect.poll(() => logText(page, 'receipt'), { timeout: 30_000 }).toMatch(/\b409\b/);
      expect(records.some((record) => record.kind === 'receipt' && record.status === 409 && typeof record.commandId === 'string')).toBe(true);
      await page.unroute('**/api/projects/*/events**');
      await expect.poll(() => logText(page, 'resync'), { timeout: 60_000 }).toMatch(/cursor_expired/);
      expect(records.some((record) => record.kind === 'resync' && record.projectId === projectId)).toBe(true);
      const realigned = await ada.client.getProject(projectId);
      await expect.poll(() => value(page, 'asOfSeq').textContent(), { timeout: 30_000 }).toContain(String(realigned.asOfSeq));
      expect(await value(page, 'activationVersion').textContent()).toContain(String(realigned.focus.activationVersion));

      // A silent provider: the silence ceiling is in the log, in words.
      tutorSteps.push({ kind: 'silent' }, { kind: 'silent' });
      await page.getByLabel('Messaggio al Tutor').fill('Ora con la versione corrente');
      await page.getByRole('button', { name: 'Invia', exact: true }).press('Enter');
      await expect.poll(() => logText(page, 'silence_cap'), { timeout: 60_000 }).toMatch(/tetto di silenzio/i);
      const receiptStatuses = new Set(records.filter((record) => record.kind === 'receipt').map((record) => record.status));
      expect([...receiptStatuses].every((status) => [200, 202, 409].includes(status as number))).toBe(true);
      expect(receiptStatuses.has(409) && (receiptStatuses.has(200) || receiptStatuses.has(202))).toBe(true);
      expect(await unnamedOrUntagged(page)).toEqual([]);
      // States and quantities in words in the accessibility tree.
      const tree = await page.getByTestId('qa-event-log').ariaSnapshot();
      expect(tree).toMatch(/Ricevuta 409/);
      expect(tree).toMatch(/Riallineamento/);
      expect(tree).toMatch(/\d+ voci/);

      // G16 attachments live in the study's «Allegati» view: their state is read there, before leaving the study.
      const attachment = (await ada.client.getProject(projectId)).attachments![0]!;
      expect(await page.getByTestId(`attachment-${attachment.attachmentId}`).textContent()).toMatch(/attivo|archiviato|cancellato/i);

      // Repository section of the dashboard (G05 import), `/#repository-<id>`: reached with the keyboard, with its own panel.
      // The study is a modal dialog that keeps the focus inside it: «Indietro al progetto» first, by keyboard too.
      await tabTo(page, `study-back-${projectId}`);
      await page.keyboard.press('Enter');
      await expect.poll(() => page.locator('dialog[open]').count(), { timeout: 30_000 }).toBe(0);
      await tabTo(page, `repository-link-${projectId}`);
      await page.keyboard.press('Enter');
      await page.waitForURL((url) => url.hash === `#repository-${projectId}`);
      await expect.poll(() => value(page, 'screen').textContent(), { timeout: 30_000 }).toMatch(/Repository/);
      // The import's job, from its receipt: the panel of the Repository screen names it once it has read the operations.
      await expect.poll(() => value(page, 'workId').textContent(), { timeout: 30_000 }).toContain(importWorkId);
      expect(await value(page, 'phase').textContent()).toMatch(/completed/);
      expect(await value(page, 'exerciseId').textContent()).toMatch(/non applicabile/);
      expect(await unnamedOrUntagged(page)).toEqual([]);
      expect(await page.getByTestId('qa-panel').ariaSnapshot()).toMatch(/Copia workId/);

      // Console: structured, correlated, without secrets.
      expect(records.length).toBeGreaterThan(0);
      for (const record of records) expect(['command', 'receipt', 'sse', 'resync', 'job', 'invocation', 'silence_cap', 'quota']).toContain(record.kind);
      expect(records.filter((record) => record.kind === 'sse').every((record) => typeof record.seq === 'number' && record.projectId === projectId)).toBe(true);
      const everything = [consoleText.join('\n'), await page.content()].join('\n');
      for (const secret of [ada.password, providerUrl, ada.cookie.split('=')[1]!, REPOSITORY_CODE]) expect(everything).not.toContain(secret);
    } finally {
      await context.close();
    }
  }, 900_000);

  it('vista spenta, altro account e amministratore: nessun pannello, registro o log strutturato, e nessun ID altrui', async () => {
    const adaProject = await studyProject(ada, 'Join riservate di Ada');
    const brunoPage = await openPage(bruno);
    const adminPage = await openPage(admin);
    const adaPage = await openPage(ada);
    try {
      await brunoPage.page.goto('/');
      await adminPage.page.goto('/');
      await expect.poll(() => brunoPage.page.getByTestId('qa-panel').isVisible(), { timeout: 30_000 }).toBe(true);
      // Ada acts; Bruno's and the administrator's surfaces never see her.
      await ada.client.sendTutorMessage(adaProject.projectId, { commandId: newCommandId(), sessionId: adaProject.sessionId, expectedActivationVersion: 1, text: 'Un altro messaggio' });
      await expect.poll(async () => (await ada.client.getProject(adaProject.projectId)).conversation?.entries.length ?? 0, { timeout: 30_000 }).toBeGreaterThan(2);
      for (const other of [brunoPage, adminPage]) {
        const text = [await other.page.content(), other.consoleText.join('\n')].join('\n');
        for (const id of [adaProject.projectId, adaProject.sessionId, ada.accountId]) expect(text).not.toContain(id);
      }
      // The administrator has no tester view of their own here: no panel, no log, no structured lines.
      expect(await adminPage.page.getByTestId('qa-panel').count()).toBe(0);
      expect(await adminPage.page.getByTestId('qa-event-log').count()).toBe(0);
      expect(adminPage.records).toEqual([]);
      // Ada's own page with the view off: nothing of the QA surface, also after actions.
      await ada.client.setTesterView({ active: false });
      await adaPage.page.goto(`/#project-${adaProject.projectId}`);
      await adaPage.page.getByTestId(`roadmap-open-conversation-${adaProject.projectId}`).click();
      await ada.client.sendTutorMessage(adaProject.projectId, { commandId: newCommandId(), sessionId: adaProject.sessionId, expectedActivationVersion: 1, text: 'Messaggio a vista spenta' });
      await expect.poll(async () => (await adaPage.page.content()).includes('Messaggio a vista spenta'), { timeout: 30_000 }).toBe(true);
      expect(await adaPage.page.getByTestId('qa-panel').count()).toBe(0);
      expect(await adaPage.page.getByTestId('qa-event-log').count()).toBe(0);
      expect(adaPage.records).toEqual([]);
      // The semantics stay with the view off: they belong to the screens, not to the QA surface.
      expect(await unnamedOrUntagged(adaPage.page)).toEqual([]);
    } finally {
      await ada.client.setTesterView({ active: true });
      for (const opened of [brunoPage, adminPage, adaPage]) await opened.context.close();
    }
  }, 600_000);
});
