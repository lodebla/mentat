// File: tests/G22-acceptance.test.ts
// Acceptance test scritto PRIMA dell'implementazione di G22, solo dal ticket e dalla spec Repository (storie 56, 103, 104); l'implementer
// può adattarlo annotando le modifiche in decisions/G22.md, senza indebolirlo.
//
// Reali (integration/mvp): importazione (`importRepository { url, reference?, private? }`, `local:<cartella>` sotto
// `MENTAT_REPOSITORY_ROOT/<username>`, `listLocalRepositories`), «Annulla» (`cancelRepositoryImport`, `repository-import-cancel-<id>`,
// «Annullata dal learner.»), «Aggiorna» G17 (`repository-update-<id>`, `repository-update-run-<id>`, stato «main: da <a> a <b>»),
// resoconto filtrato (`getRepositoryImportReport(projectId, reason)`, `repository-report-reason-<id>`, `repository-report-load-<id>`,
// lista «Esclusioni del repository»), motivi di esclusione dell'engine (`binary`, `file-too-large`, `non-utf8-content`,
// `lfs-pointer-not-downloaded`, `non-utf8-path`, `control-character-path`, `alias-outside-repository`), `readRepositoryFile` con
// `kind: 'alias'` e `targetPath`, visore `/projects/:id/repository?path=` con righe `#L<n>`, letture del Tutor («Ha letto N fonte/i»,
// `tutor-reads-<turnId>`), allegati G13/G16 (`attachment-archive-<id>`, gruppo «Archiviare <nome>», `attachment-archive-confirm-<id>`,
// «Ripristina <nome>»), messaggi d'errore 400 di `normalizeRepositorySource` («Only HTTPS repository URLs are allowed.», «Repository URLs
// must not contain embedded credentials.», «Percorso locale non consentito.»), codici `address_blocked`, `repository_content_limit`,
// `redirect_required` + `redirectUrl`, `saveGitCredential` su progetto altrui → 404; account di prova (`createAccount({ isTest: true })`),
// vista tester (`updateAccount({ testerViewEnabled })`, `setTesterView`), pannello QA I20/I21 (`qa-panel`, `qa-value-workId`,
// `qa-simulations`), `simulateProviderOutcome` → 403 `simulation_not_allowed` fuori da un account di prova; confine di rete di test G21
// (`createTestHttpsOrigin`, opzione `egress`), limiti per ambiente (`limits`).
// Ipotesi (adattare senza indebolire i comportamenti verificati):
// - la matrice di sicurezza è `docs/security-matrix.md`: una riga di tabella per controllo, con almeno una prova citata come
//   `tests/<file>.test.ts › <titolo esatto del test>`;
// - la prova con screen reader reale è registrata in `docs/accessibility.md`, sezione «## Prova con screen reader», con lettore, browser,
//   data ed esito per letture, importazioni e consultazione del codice;
// - il visore del codice ha un contenitore focalizzabile `repository-file-code` con nome accessibile, scorrevole con le frecce;
// - una cartella locale che è un symlink verso la radice di un altro utente è rifiutata come `local_repository_invalid`;
// - una credenziale salvata per un'altra origine non viene mai inviata all'origine dell'importazione.
// Nessuna API nuova di prodotto; nessun accesso diretto al database.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect as ui, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatApiError, MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, createTestHttpsOrigin, type TestEnvironment, type TestHttpsOrigin } from '../packages/testing/src/index';

type Account = { email: string; username: string; password: string; cookie: string; client: MentatClient; accountId: string };

const START = Date.parse('2026-07-01T09:00:00.000Z');
const TUTOR_MODEL = 'g22-tutor-model';
const ROADMAP_MODEL = 'g22-roadmap-model';
const PERFORMANCE_ID = crypto.randomUUID();
// The study view opens only on an approved roadmap: one node, `node-a`, the one the Tutor asks about.
const ROADMAP = {
  version: '1',
  concepts: [{ id: 'node-a', title: 'Query', estimatedMinutes: 30, prerequisiteIds: [] }],
  targets: [{ id: 't1', conceptId: 'node-a', revision: '1', statement: 'Spiegare la query', requiredLevel: 2 }],
  performances: [{ id: PERFORMANCE_ID, description: 'Spiegare la query', conceptIds: ['node-a'] }],
};
const PUBLIC_HOST = 'git.pubblico-g22.test';
const MOVED_HOST = 'git.spostato-g22.test';
const PRIVATE_DNS_HOST = 'git.dns-privato-g22.test';
const TOKEN = 'token-privato-g22-91af';
const QUERY_V1 = 'export const query_g22 = 1;\n' + `export const lunga_g22 = '${'x'.repeat(400)}';\n` + 'export const fine_g22 = 3;\n';
const QUERY_V2 = QUERY_V1 + 'export const nuova_g22 = 4;\n';
const BRUNO_CODE = 'const soloDiBruno_g22 = 9;';
const NOTE = 'APPUNTI g22: da archiviare.\n';
const INTERACTIVE_ROLES = new Set(['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'listbox', 'menuitem', 'tab', 'switch', 'slider', 'spinbutton', 'searchbox']);
const MATRIX_CONTROLS: [string, RegExp][] = [
  ['schemi', /schem/i], ['credenziali nell’URL', /credenziali nell.URL/i], ['DNS', /\bDNS\b/], ['redirect', /redirect/i],
  ['origine del token', /origine del token/i], ['isolamento locale', /isolamento locale/i], ['symlink', /symlink/i],
  ['percorsi anomali', /percorsi anomali/i], ['codifiche', /codific/i], ['LFS', /\bLFS\b/], ['limiti', /limit/i], ['annullamento', /annullament/i],
];

const nowMs = START;
let environment: TestEnvironment;
let origin: TestHttpsOrigin;
let browser: Browser;
let fixtureDirectory = '';
const bare: Record<string, string> = {};
const sources: Record<string, string> = {};
const hits: { host: string; path: string; authorization: string | undefined }[] = [];
let releaseSlow: () => void = () => undefined;
let slowGate: Promise<void> = Promise.resolve();
let slowRequests = 0;
const previousEnvironment = { MENTAT_REPOSITORY_ROOT: process.env.MENTAT_REPOSITORY_ROOT, MENTAT_GIT_INTERNAL_HOSTS: process.env.MENTAT_GIT_INTERNAL_HOSTS };
const person = (name: string): Account => ({ email: `g22-${name}@example.test`, username: name, password: `a-long-g22-${name}-password`, cookie: '', client: undefined as unknown as MentatClient, accountId: '' });
const admin = person('amministratore');
const ada = person('ada');
const bruno = person('bruno');
const carla = person('carla');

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

// The Tutor asks; when the learner writes «leggi:<file>» it reads that file of the copy first (as in G21).
const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { model: string; tools?: { function: { name: string } }[]; messages?: { role: string; content: unknown }[] };
    if (input.model !== TUTOR_MODEL && input.model !== ROADMAP_MODEL) { response.writeHead(400).end(); return; }
    const messages = input.messages ?? [];
    const lastUser = messages.map((message) => message.role).lastIndexOf('user');
    const learnerText = lastUser < 0 ? '' : JSON.stringify(messages[lastUser]!.content);
    const read = messages.slice(lastUser + 1).find((message) => message.role === 'tool');
    const file = /leggi:([\w./-]+)/.exec(learnerText)?.[1];
    const call = input.model === ROADMAP_MODEL ? { name: 'propose_roadmap', arguments: JSON.stringify(ROADMAP) }
      : file && !read && (input.tools ?? []).some((tool) => tool.function.name === 'read_file')
        ? { name: 'read_file', arguments: JSON.stringify({ path: file }) }
        : { name: 'ask', arguments: JSON.stringify({ conceptId: 'node-a', intent: 'Capire', presentation: { message: read ? 'Ho letto il file che hai indicato.' : 'Come procedi?' }, response: { kind: 'free_text' } }) };
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'g22', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-0', type: 'function', function: call }] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

const packet = (line: string) => Buffer.from(`${(line.length + 4).toString(16).padStart(4, '0')}${line}`);

/** Git smart HTTP: `codice` (updated by the test), `lento` (held until released), `privato` (token), `rimanda` (redirect to another host), `grande` (over the text limit). */
function serveGit(request: IncomingMessage, response: ServerResponse): void {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => { chunks.push(chunk); });
  request.on('end', () => {
    const url = request.url ?? '';
    const host = (request.headers.host ?? '').split(':')[0]!;
    hits.push({ host, path: url, authorization: request.headers.authorization });
    const name = /^\/team\/(\w+)\.git\//.exec(url)?.[1] ?? '';
    if (name === 'rimanda') {
      response.writeHead(301, { location: `https://${MOVED_HOST}/team/codice.git/info/refs?service=git-upload-pack` }).end();
      return;
    }
    if (name === 'privato' && request.headers.authorization !== `Basic ${Buffer.from(`git:${TOKEN}`).toString('base64')}`) {
      response.writeHead(401, { 'www-authenticate': 'Basic realm="git"' }).end();
      return;
    }
    const repository = bare[name];
    if (!repository) { response.writeHead(404).end(); return; }
    const header = request.headers['git-protocol'];
    const protocol = (Array.isArray(header) ? header[0] : header) ?? 'version=0';
    const env = { ...process.env, GIT_PROTOCOL: protocol };
    if (request.method === 'GET' && url.endsWith('/info/refs?service=git-upload-pack')) {
      const advertisement = execFileSync('git', ['upload-pack', '--stateless-rpc', '--advertise-refs', repository], { env });
      response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement', 'cache-control': 'no-cache' });
      response.end(protocol === 'version=2' ? advertisement : Buffer.concat([packet('# service=git-upload-pack\n'), Buffer.from('0000'), advertisement]));
    } else if (request.method === 'POST' && url.endsWith('/git-upload-pack')) {
      const send = () => {
        if (response.destroyed) return;
        response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-result' }).end(execFileSync('git', ['upload-pack', '--stateless-rpc', repository], { input: Buffer.concat(chunks), env, maxBuffer: 16 * 1024 * 1024 }));
      };
      if (name === 'lento') { slowRequests += 1; void slowGate.then(send); } else send();
    } else {
      response.writeHead(404).end();
    }
  });
}

function holdSlowRepository(): void {
  slowGate = new Promise((resolve) => { releaseSlow = resolve; });
}

function committedRepository(directory: string, files: Record<string, string | Buffer>, extra?: (directory: string) => void): void {
  mkdirSync(directory, { recursive: true });
  for (const args of [['init', '-b', 'main'], ['config', 'user.email', 'fixture@example.test'], ['config', 'user.name', 'Fixture']]) execFileSync('git', args, { cwd: directory, stdio: 'ignore' });
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(directory, file, '..'), { recursive: true });
    writeFileSync(join(directory, file), content);
  }
  extra?.(directory);
  execFileSync('git', ['add', '-A'], { cwd: directory, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'fixture'], { cwd: directory, stdio: 'ignore' });
}

function publish(name: string, files: Record<string, string | Buffer>): void {
  sources[name] = join(fixtureDirectory, `${name}-source`);
  committedRepository(sources[name]!, files);
  bare[name] = join(fixtureDirectory, `${name}.git`);
  execFileSync('git', ['clone', '--bare', sources[name]!, bare[name]!], { cwd: fixtureDirectory, stdio: 'ignore' });
}

const head = (name: string) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sources[name]!, encoding: 'utf8' }).trim();

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function login(account: Account): Promise<void> {
  account.cookie = '';
  connect(account);
  await account.client.login({ identifier: account.email, password: account.password });
}

async function readyProject(account: Account, topic: string): Promise<string> {
  const { projectId } = await account.client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Procedere', expectedCapabilities: 'Spiegare' } });
  await expect.poll(async () => (await account.client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  return projectId;
}

async function importStatus(account: Account, projectId: string, status: string, timeout = 60_000): Promise<void> {
  await expect.poll(async () => (await account.client.getProject(projectId)).repositoryImport?.status, { timeout }).toBe(status);
}

async function imported(account: Account, topic: string, url: string): Promise<string> {
  const projectId = await readyProject(account, topic);
  await account.client.importRepository(projectId, { commandId: newCommandId(), url, ...(url.startsWith('https:') ? { reference: 'refs/heads/main' } : {}) });
  await importStatus(account, projectId, 'completed');
  return projectId;
}

/** The 400 a first import gets before anything is queued: its message, or `null` if it was accepted. */
async function rejectedImport(account: Account, projectId: string, input: { url: string; private?: true }): Promise<string | null> {
  try {
    await account.client.importRepository(projectId, { commandId: newCommandId(), reference: 'refs/heads/main', ...input });
    return null;
  } catch (error) {
    if (!(error instanceof MentatApiError)) throw error;
    expect(error.status).toBe(400);
    return error.message;
  }
}

async function statusOf(promise: Promise<unknown>): Promise<number> {
  try { await promise; return 200; } catch (error) { if (error instanceof MentatApiError) return error.status; throw error; }
}

async function openPage(account: Account, options: { narrow?: boolean } = {}): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    baseURL: environment.baseUrl!,
    // Words, not colours or motion: forced colours and reduced motion for every page of this file.
    forcedColors: 'active', reducedMotion: 'reduce',
    viewport: options.narrow ? { width: 360, height: 740 } : { width: 1280, height: 900 },
  });
  const [name, ...value] = account.cookie.split('=');
  await context.addCookies([{ name: name!, value: value.join('='), url: environment.baseUrl! }]);
  const page = await context.newPage();
  // No colour carries meaning: every colour is flattened to the same one on top of the forced colours.
  page.on('load', () => { void page.addStyleTag({ content: '*{color:#000!important;background:#fff!important;border-color:#000!important;animation:none!important;transition:none!important}' }).catch(() => undefined); });
  // Diagnostics only: a client exception or a refused API call is in the log when a step fails.
  page.on('pageerror', (error) => { console.error(`[g22 pageerror] ${error.stack ?? error.message}`); });
  page.on('response', (response) => { if (response.status() >= 400 && response.url().includes('/api/')) console.error(`[g22 api] ${response.status()} ${response.request().method()} ${response.url()}`); });
  return { context, page };
}

/**
 * Tab only, as a keyboard user (from I20): focuses the element with this test id or fails after a whole round of the page's focusable
 * elements (as I23: with the projects earlier tests leave on the dashboard a fixed 400 presses is not a round).
 */
async function tabTo(page: Page, testId: string): Promise<void> {
  await page.getByTestId(testId).waitFor({ state: 'attached' }).catch(async (error: unknown) => {
    throw new Error(`«${testId}» is not on the page: ${(await page.evaluate(() => document.body.innerText)).slice(0, 3000)}`, { cause: error });
  });
  const { key, focusables } = await page.evaluate((id) => {
    const target = document.querySelector(`[data-testid="${id}"]`);
    const focused = document.activeElement;
    const count = document.querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex]').length;
    return { key: target && focused && focused !== document.body && focused.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_PRECEDING ? 'Shift+Tab' : 'Tab', focusables: count };
  }, testId);
  const trail: string[] = [];
  for (let presses = 0; presses < focusables + 10; presses += 1) {
    await page.keyboard.press(key);
    const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.tagName ?? 'nessuno');
    if (focused === testId) return;
    if (trail.at(-1) !== focused) trail.push(focused);
  }
  const where = await page.evaluate(() => ({ dialog: document.querySelector('dialog[open]')?.getAttribute('aria-label') ?? 'nessuno', focused: document.activeElement?.outerHTML.slice(0, 300) ?? '', text: document.body.innerText.slice(0, 1500) }));
  throw new Error(`«${testId}» is not reachable with ${key} (${focusables} focusable elements): ${trail.slice(-8).join(' → ')}; dialog aperto: ${where.dialog}; fuoco: ${where.focused}; pagina: ${where.text}.`);
}

/** A keyboard user picks an option of the focused, closed `<select>` with ArrowDown, one key at a time (each key is its own change). */
async function chooseWithArrows(page: Page, testId: string, value: string): Promise<void> {
  const select = page.getByTestId(testId);
  for (let presses = 0; presses < 20; presses += 1) {
    if (await select.inputValue() === value) return;
    await page.keyboard.press('ArrowDown');
  }
  throw new Error(`«${value}» is not reachable with ArrowDown in «${testId}» (now «${await select.inputValue()}»).`);
}

/**
 * Every interactive node of the accessibility tree has a name, and its DOM element a `data-testid` (from I20). The parts the browser draws
 * inside a native control (the hour and minute fields of `<input type="time">`) cannot carry attributes: the control itself is checked.
 */
async function unnamedOrUntagged(page: Page): Promise<string[]> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { nodes } = await cdp.send('Accessibility.getFullAXTree') as { nodes: { role?: { value?: string }; name?: { value?: string }; ignored?: boolean; backendDOMNodeId?: number }[] };
    const problems: string[] = [];
    for (const node of nodes) {
      const role = node.role?.value ?? '';
      if (node.ignored || !INTERACTIVE_ROLES.has(role) || node.backendDOMNodeId === undefined) continue;
      const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: node.backendDOMNodeId }) as { object: { objectId?: string } };
      const { result } = await cdp.send('Runtime.callFunctionOn', {
        objectId: object.objectId!, returnByValue: true,
        functionDeclaration: 'function () { const root = this.getRootNode(); const host = root instanceof ShadowRoot ? root.host : null; return host && /^(INPUT|SELECT|TEXTAREA)$/.test(host.tagName) ? { tag: host.tagName.toLowerCase(), testId: host.getAttribute("data-testid"), name: host.getAttribute("aria-label") ?? host.labels?.[0]?.textContent ?? "" } : null; }',
      }) as { result: { value: { tag: string; testId: string | null; name: string } | null } };
      if (result.value) {
        const control = result.value;
        if (!control.name.trim() || !control.testId) problems.push(`${role} dentro <${control.tag}> «${control.name}» testid=${control.testId ?? '—'}`);
        continue;
      }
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

describe('G22 acceptance: flussi accessibili su importazione, Annulla, Aggiorna, resoconto, codice, letture e allegati; matrice di sicurezza su flussi reali', () => {
  beforeAll(async () => {
    fixtureDirectory = mkdtempSync(join(tmpdir(), 'mentat-g22-'));
    const excluded = { 'immagine.bin': Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]), 'grande.txt': 'a'.repeat(1_000_001) };
    publish('codice', { 'src/query.ts': QUERY_V1, ...excluded });
    publish('lento', { 'src/query.ts': QUERY_V1 });
    publish('privato', { 'src/privato.ts': 'export const privato_g22 = 1;\n' });
    publish('grande', { 'uno.txt': 'b'.repeat(90_000), 'due.txt': 'c'.repeat(90_000), 'tre.txt': 'd'.repeat(90_000) });
    // Ada's local folder: every anomaly the engine excludes, from a real working tree.
    committedRepository(join(fixtureDirectory, 'local', ada.username, 'anomalie'), {
      'src/query.ts': QUERY_V1,
      'immagine.bin': Buffer.from([0x89, 0x50, 0x00, 0x01]),
      'latin1.txt': Buffer.from([0x63, 0x61, 0x66, 0xe8, 0x0a]),
      'modello.bin': 'version https://git-lfs.github.com/spec/v1\noid sha256:' + 'e'.repeat(64) + '\nsize 12345\n',
      'grande.txt': 'a'.repeat(1_000_001),
      'ctl\u0001.ts': 'export const controllo = 1;\n',
    }, (directory) => {
      writeFileSync(Buffer.from([...Buffer.from(join(directory, 'nome-')), 0xff, ...Buffer.from('.txt')]), 'nome non UTF-8\n');
      symlinkSync('src/query.ts', join(directory, 'alias.ts'));
      symlinkSync('/etc/passwd', join(directory, 'fuori.txt'));
    });
    committedRepository(join(fixtureDirectory, 'local', bruno.username, 'segreto'), { 'segreto.ts': `${BRUNO_CODE}\n` });
    committedRepository(join(fixtureDirectory, 'local', carla.username, 'codice'), { 'src/query.ts': QUERY_V1 });
    symlinkSync(join(fixtureDirectory, 'local', bruno.username, 'segreto'), join(fixtureDirectory, 'local', ada.username, 'ponte'));
    origin = await createTestHttpsOrigin({ [PUBLIC_HOST]: '93.184.216.34', [MOVED_HOST]: '93.184.216.35', [PRIVATE_DNS_HOST]: '10.22.0.9' }, serveGit);
    process.env.MENTAT_REPOSITORY_ROOT = join(fixtureDirectory, 'local');
    delete process.env.MENTAT_GIT_INTERNAL_HOSTS;
    const providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true, clock: { now: () => new Date(nowMs) },
      egress: origin.egress, limits: { repositoryMaxTextBytes: 200_000 } });
    connect(admin);
    await admin.client.bootstrap({ code: await createBootstrapCode(environment), email: admin.email, username: admin.username, password: admin.password, birthYear: 1985 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    for (const [role, model] of [['tutor', TUTOR_MODEL], ['roadmap_generator', ROADMAP_MODEL]] as const) {
      await admin.client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model,
        endpointCredentialId: credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {} });
    }
    await admin.client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
    // Ada is a test account (the QA agent's); Bruno an ordinary learner; Carla a second test account for the simulation panel (test 4).
    for (const [learner, isTest] of [[ada, true], [bruno, false], [carla, true]] as const) {
      learner.accountId = (await admin.client.createAccount({ email: learner.email, username: learner.username, password: learner.password, birthYear: 1994, ...(isTest ? { isTest } : {}) })).accountId;
      await login(learner);
      for (const disclosure of await learner.client.getProviderDisclosures()) await learner.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
      await learner.client.saveTelemetryPreferences({ account: { quality: false, content: false } });
    }
    browser = await chromium.launch();
  }, 240_000);

  afterAll(async () => {
    releaseSlow();
    await browser?.close();
    await environment?.close();
    await origin?.close();
    for (const [key, value] of Object.entries(previousEnvironment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    if (provider.listening) { provider.closeAllConnections(); const closed = once(provider, 'close'); provider.close(); await closed; }
    if (fixtureDirectory) rmSync(fixtureDirectory, { recursive: true, force: true });
  }, 60_000);

  it('importazione, «Annulla», resoconto filtrato e «Aggiorna» con la sola tastiera, stati in parole e controlli con nome e identificativo stabile', async () => {
    // The initial QA flows run with the tester view off: no simulation panel is needed to complete them.
    expect((await ada.client.getSession()).isTestAccount).toBe(true);
    const projectId = await readyProject(ada, 'Importazione da tastiera');
    const slowId = await readyProject(ada, 'Importazione annullata');
    const { context, page } = await openPage(ada);
    try {
      // Import: URL and reference typed, submit with Enter, never a click.
      await page.goto(`/#repository-${projectId}`);
      const section = page.getByTestId(`repository-section-${projectId}`);
      await ui(section).toBeVisible();
      await ui(section.getByTestId(`repository-import-${projectId}`)).toBeEnabled({ timeout: 15_000 });
      await tabTo(page, `repository-url-${projectId}`);
      await page.keyboard.type(`https://${PUBLIC_HOST}/team/codice.git`);
      await tabTo(page, `repository-reference-input-${projectId}`);
      await page.keyboard.type('refs/heads/main');
      await tabTo(page, `repository-import-${projectId}`);
      await page.keyboard.press('Enter');
      await importStatus(ada, projectId, 'completed');
      const firstCommit = head('codice');
      await ui(section.getByText(firstCommit, { exact: true })).toBeVisible({ timeout: 15_000 });
      // IPOTESI: «nomi e identificativi stabili» = ogni nodo interattivo ha nome accessibile e `data-testid` (criterio di I20).
      expect(await unnamedOrUntagged(page)).toEqual([]);

      // «Annulla» while the worker is held on the pack: the state is a sentence in a status, the outcome too.
      holdSlowRepository();
      await page.goto(`/#repository-${slowId}`);
      const slowSection = page.getByTestId(`repository-section-${slowId}`);
      await ui(slowSection.getByTestId(`repository-import-${slowId}`)).toBeEnabled({ timeout: 15_000 });
      await tabTo(page, `repository-url-${slowId}`);
      await page.keyboard.type(`https://${PUBLIC_HOST}/team/lento.git`);
      await tabTo(page, `repository-reference-input-${slowId}`);
      await page.keyboard.type('refs/heads/main');
      await tabTo(page, `repository-import-${slowId}`);
      await page.keyboard.press('Enter');
      await expect.poll(() => slowRequests, { timeout: 60_000 }).toBeGreaterThan(0);
      await ui(slowSection.getByRole('status').filter({ hasText: 'Importazione del repository in corso.' })).toBeVisible({ timeout: 15_000 });
      // IPOTESI: nome accessibile e `data-testid` su ogni nodo interattivo, anche durante l'importazione.
      expect(await unnamedOrUntagged(page)).toEqual([]);
      await tabTo(page, `repository-import-cancel-${slowId}`);
      await ui(page.getByTestId(`repository-import-cancel-${slowId}`)).toHaveAccessibleName('Annulla');
      await page.keyboard.press('Enter');
      await ui(slowSection.getByRole('status').filter({ hasText: 'Annullata dal learner.' })).toBeVisible({ timeout: 15_000 });
      releaseSlow();
      await importStatus(ada, slowId, 'cancelled');
      // A cancelled import never publishes, even once the origin answers.
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect((await ada.client.getProject(slowId)).repositorySource).toBeNull();

      // Report filter: reason chosen and loaded from the keyboard; the list names each path with its reason in words.
      await page.goto(`/#repository-${projectId}`);
      await tabTo(page, `repository-report-reason-${projectId}`);
      await ui(page.getByTestId(`repository-report-reason-${projectId}`)).toHaveAccessibleName('Motivo di esclusione');
      await chooseWithArrows(page, `repository-report-reason-${projectId}`, 'binary');
      await tabTo(page, `repository-report-load-${projectId}`);
      await page.keyboard.press('Enter');
      // Every project's section lists its exclusions: the list read is the one of this project.
      const exclusions = page.getByTestId(`repository-section-${projectId}`).getByRole('list', { name: 'Esclusioni del repository' });
      await ui(exclusions.getByRole('listitem')).toHaveText(['immagine.bin — binary'], { timeout: 15_000 });
      expect((await ada.client.getRepositoryImportReport(projectId, 'file-too-large')).entries.map((entry) => entry.path)).toEqual(['grande.txt']);

      // «Aggiorna»: a new commit at the origin, run from the keyboard; the outcome names the reference and both commits in words.
      writeFileSync(join(sources.codice!, 'src/query.ts'), QUERY_V2);
      execFileSync('git', ['commit', '-am', 'v2'], { cwd: sources.codice!, stdio: 'ignore' });
      execFileSync('git', ['push', bare.codice!, 'main'], { cwd: sources.codice!, stdio: 'ignore' });
      const secondCommit = head('codice');
      const update = page.getByTestId(`repository-update-${projectId}`);
      await ui(update).toHaveAccessibleName('Aggiornamento del repository');
      await tabTo(page, `repository-update-run-${projectId}`);
      await ui(page.getByTestId(`repository-update-run-${projectId}`)).toHaveAccessibleName('Aggiorna');
      await page.keyboard.press('Enter');
      await ui(update.getByRole('status')).toHaveText(`main: da ${firstCommit.slice(0, 7)} a ${secondCommit.slice(0, 7)}`, { timeout: 60_000 });
      expect((await ada.client.readRepositoryFile(projectId, 'src/query.ts')).content).toBe(QUERY_V2);
      // IPOTESI: nome accessibile e `data-testid` su ogni nodo interattivo, anche dopo «Aggiorna».
      expect(await unnamedOrUntagged(page)).toEqual([]);
      // No state is carried by colour or motion alone: with colours flattened every status still reads as a sentence.
      // An empty status is a live region waiting for its announcement (it must exist before the text arrives): only shown text is read.
      for (const text of await page.getByRole('status').allTextContents()) if (text.trim()) expect(text.trim()).toMatch(/\p{L}{3,}/u);
    } finally {
      releaseSlow();
      await context.close();
    }
  }, 420_000);

  it('schermo stretto e tastiera: visore del codice e righe citate, letture del Tutor, filtro del resoconto e archiviazione di un allegato', async () => {
    const projectId = await imported(ada, 'Codice su schermo stretto', 'local:anomalie');
    await ada.client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: PERFORMANCE_ID, statement: 'Spiegare la query' }] });
    await ada.client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await ada.client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await ada.client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await ada.client.getProject(projectId)).roadmap!.version! });
    const activation = await ada.client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
    const sessionId = activation.refs.sessionId!;
    const version = (await ada.client.getProject(projectId)).focus.activationVersion;
    await ada.client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text: 'Ecco i miei appunti',
      attachments: [{ name: 'appunti.md', contentBase64: Buffer.from(NOTE).toString('base64') }] });
    await expect.poll(async () => (await ada.client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
    const attachment = (await ada.client.getProject(projectId)).attachments![0]!;
    const { context, page } = await openPage(ada, { narrow: true });
    try {
      // Source view: a cited line is the target of its anchor and in view; the code scrolls in its own box, not the page.
      await page.goto(`/projects/${projectId}/repository?path=${encodeURIComponent('src/query.ts')}#L2`);
      await ui(page.getByRole('heading', { level: 1, name: 'src/query.ts' })).toBeVisible();
      // IPOTESI: l'ancora `#L<n>` porta la riga citata nella vista, anche su schermo stretto.
      await ui(page.locator('#L2')).toBeInViewport();
      await ui(page.locator('ol > li')).toHaveCount(QUERY_V1.split('\n').length);
      // IPOTESI: «schermo stretto» = nessuno scorrimento orizzontale della pagina a 360 px.
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
      // IPOTESI: contenitore del codice focalizzabile con nome accessibile, scorrevole con le frecce (`repository-file-code`).
      await tabTo(page, 'repository-file-code');
      await ui(page.getByTestId('repository-file-code')).toHaveAccessibleName(/src\/query\.ts/);
      const before = await page.getByTestId('repository-file-code').evaluate((element) => element.scrollLeft);
      for (let press = 0; press < 10; press += 1) await page.keyboard.press('ArrowRight');
      // The browser scrolls the focused box with an animation: the position is read until it settles.
      await expect.poll(() => page.getByTestId('repository-file-code').evaluate((element) => element.scrollLeft), { timeout: 5_000 }).toBeGreaterThan(before);
      // IPOTESI: nome accessibile e `data-testid` su ogni nodo interattivo del visore.
      expect(await unnamedOrUntagged(page)).toEqual([]);
      // An alias opens on its target, and says so in words.
      await page.goto(`/projects/${projectId}/repository?path=alias.ts`);
      await ui(page.getByText('Alias di src/query.ts')).toBeVisible();

      // Tutor reads: the message typed and sent from the keyboard; the read is announced in a live region, then listed by path.
      // The study opens from the project with «Apri conversazione» (as in I20), from the keyboard.
      await page.goto(`/#project-${projectId}`);
      await tabTo(page, `roadmap-open-conversation-${projectId}`);
      await page.keyboard.press('Enter');
      const chat = page.getByRole('region', { name: 'Conversazione di studio' });
      await ui(chat).toBeVisible({ timeout: 15_000 });
      await tabTo(page, 'tutor-message');
      await page.keyboard.type('leggi:src/query.ts');
      await tabTo(page, 'tutor-send');
      await page.keyboard.press('Enter');
      await ui(chat.locator('[aria-live="polite"]').getByText('Ho letto il file che hai indicato.')).toBeVisible({ timeout: 60_000 });
      const reads = chat.locator('details.tutor-reads').last();
      await ui(reads.locator('summary')).toHaveText(/Ha letto 1 fonte/);
      const readsId = await reads.locator('summary').getAttribute('data-testid');
      expect(readsId).toMatch(/^tutor-reads-/);
      await tabTo(page, readsId!);
      await page.keyboard.press('Enter');
      // IPOTESI: la lettura del Tutor è registrata come `repository:src/query.ts` ed elencata col percorso.
      await ui(reads.getByRole('listitem')).toHaveText(['src/query.ts']);
      // IPOTESI: nessuno scorrimento orizzontale della conversazione a 360 px.
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);

      // Attachment archive: open, read the notice, confirm, all from the keyboard; the new state is a word, the next action has a name.
      const attachments = page.getByRole('region', { name: 'Allegati' });
      await tabTo(page, `attachment-archive-${attachment.attachmentId}`);
      await ui(page.getByTestId(`attachment-archive-${attachment.attachmentId}`)).toHaveAccessibleName('Archivia appunti.md');
      await page.keyboard.press('Enter');
      await ui(attachments.getByRole('group', { name: 'Archiviare appunti.md' })).toBeVisible();
      await tabTo(page, `attachment-archive-confirm-${attachment.attachmentId}`);
      await page.keyboard.press('Enter');
      // IPOTESI: lo stato dell'allegato è scritto in parole nella sua voce («archiviato»).
      await ui(page.getByTestId(`attachment-${attachment.attachmentId}`)).toContainText(/archiviat/i, { timeout: 15_000 });
      await ui(page.getByTestId(`attachment-restore-${attachment.attachmentId}`)).toHaveAccessibleName('Ripristina appunti.md');
      expect((await ada.client.getProject(projectId)).attachments![0]!.status).toBe('archived');
      // IPOTESI: nome accessibile e `data-testid` su ogni nodo interattivo dello studio con gli allegati.
      expect(await unnamedOrUntagged(page)).toEqual([]);

      // Report filter on the narrow screen, keyboard only, without horizontal scrolling of the page.
      // The study is a modal dialog: back to the project from the keyboard, then to its Repository section (as in I20).
      await tabTo(page, `study-back-${projectId}`);
      await page.keyboard.press('Enter');
      await expect.poll(() => page.locator('dialog[open]').count(), { timeout: 30_000 }).toBe(0);
      await tabTo(page, `repository-link-${projectId}`);
      await page.keyboard.press('Enter');
      await page.waitForURL((url) => url.hash === `#repository-${projectId}`);
      await tabTo(page, `repository-report-reason-${projectId}`);
      await chooseWithArrows(page, `repository-report-reason-${projectId}`, 'lfs-pointer-not-downloaded');
      await tabTo(page, `repository-report-load-${projectId}`);
      await page.keyboard.press('Enter');
      await ui(page.getByTestId(`repository-section-${projectId}`).getByRole('list', { name: 'Esclusioni del repository' }).getByRole('listitem')).toHaveText(['modello.bin — lfs-pointer-not-downloaded'], { timeout: 15_000 });
      // IPOTESI: nessuno scorrimento orizzontale col resoconto aperto a 360 px.
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    } finally {
      await context.close();
    }
  }, 360_000);

  it('matrice API su flussi reali: schemi, credenziali nell’URL, DNS e redirect, origine del token, isolamento locale, symlink, percorsi anomali, codifiche, LFS, limiti e annullamento', async () => {
    const probe = await readyProject(bruno, 'Indirizzi rifiutati');
    // Schemes: only HTTPS (and `local:` on a self-hosted instance).
    for (const url of ['http://git.pubblico-g22.test/team/codice.git', 'git://git.pubblico-g22.test/team/codice.git', 'ssh://git.pubblico-g22.test/team/codice.git', 'file:///etc/passwd', 'ftp://git.pubblico-g22.test/x']) {
      expect(await rejectedImport(bruno, probe, { url })).toBe('Only HTTPS repository URLs are allowed.');
    }
    // Credentials in the URL are refused before anything is stored or queued.
    for (const url of [`https://utente:${TOKEN}@${PUBLIC_HOST}/team/privato.git`, `https://${TOKEN}@${PUBLIC_HOST}/team/privato.git`]) {
      expect(await rejectedImport(bruno, probe, { url })).toBe('Repository URLs must not contain embedded credentials.');
    }
    expect((await bruno.client.getProject(probe)).repositoryImport ?? null).toBeNull();
    expect(hits.some((hit) => hit.path.includes(TOKEN) || hit.authorization?.includes(Buffer.from(`utente:${TOKEN}`).toString('base64')))).toBe(false);

    // DNS: a name resolving to a private address (not an allowed internal host) and a metadata address are blocked at the worker.
    // IPOTESI: un nome che il DNS risolve a un indirizzo privato, non ammesso come host interno, finisce `address_blocked`.
    for (const url of [`https://${PRIVATE_DNS_HOST}/team/codice.git`, 'https://169.254.169.254/team/codice.git']) {
      const projectId = await readyProject(bruno, `Bloccato ${url}`);
      await bruno.client.importRepository(projectId, { commandId: newCommandId(), url, reference: 'refs/heads/main' });
      await importStatus(bruno, projectId, 'failed');
      expect((await bruno.client.getProject(projectId)).repositoryImport).toMatchObject({ errorCode: 'address_blocked' });
      expect((await bruno.client.getProject(projectId)).repositorySource).toBeNull();
    }
    expect(hits.some((hit) => hit.host === PRIVATE_DNS_HOST)).toBe(false);

    // Redirect to another host: the learner is asked, the token never follows.
    const redirected = await readyProject(bruno, 'Redirect');
    await bruno.client.saveGitCredential({ sourceId: redirected, origin: `https://${PUBLIC_HOST}`, token: TOKEN });
    await bruno.client.importRepository(redirected, { commandId: newCommandId(), url: `https://${PUBLIC_HOST}/team/rimanda.git`, reference: 'refs/heads/main', private: true });
    await importStatus(bruno, redirected, 'redirect_required');
    expect((await bruno.client.getProject(redirected)).repositoryImport?.redirectUrl).toBe(`https://${MOVED_HOST}/team/codice.git`);
    expect(hits.filter((hit) => hit.host === MOVED_HOST && hit.authorization !== undefined)).toEqual([]);

    // Token origin: a credential linked to another origin is never sent; a credential cannot be linked to someone else's source.
    const wrongOrigin = await readyProject(bruno, 'Origine del token');
    // A credential is linked to a source with any origin; it is then sent only to that origin.
    expect(await statusOf(bruno.client.saveGitCredential({ sourceId: wrongOrigin, origin: `https://${MOVED_HOST}`, token: TOKEN }))).toBe(200);
    await bruno.client.importRepository(wrongOrigin, { commandId: newCommandId(), url: `https://${PUBLIC_HOST}/team/privato.git`, reference: 'refs/heads/main', private: true });
    await expect.poll(async () => (await bruno.client.getProject(wrongOrigin)).repositoryImport?.status, { timeout: 60_000 }).not.toBe('importing');
    // IPOTESI: una credenziale di un'altra origine equivale a nessuna credenziale per questa importazione.
    expect((await bruno.client.getProject(wrongOrigin)).repositoryImport?.status).not.toBe('completed');
    expect(hits.filter((hit) => hit.host === PUBLIC_HOST && hit.path.startsWith('/team/privato.git') && hit.authorization !== undefined)).toEqual([]);
    expect(await statusOf(ada.client.saveGitCredential({ sourceId: wrongOrigin, origin: `https://${PUBLIC_HOST}`, token: TOKEN }))).toBe(404);

    // Local isolation: no path outside the learner's root, no other learner's folder, not even through a symlinked folder.
    const local = await readyProject(ada, 'Isolamento locale');
    for (const url of [`local:../${bruno.username}/segreto`, 'local:/etc', 'local:anomalie/../../bruno/segreto', 'local:.']) {
      expect(await rejectedImport(ada, local, { url })).toBe('Percorso locale non consentito.');
    }
    expect((await ada.client.listLocalRepositories()).repositories).not.toContain('segreto');
    for (const url of ['local:segreto', 'local:ponte']) {
      const projectId = await readyProject(ada, `Locale ${url}`);
      await ada.client.importRepository(projectId, { commandId: newCommandId(), url });
      await importStatus(ada, projectId, 'failed');
      // IPOTESI: anche una cartella che è un symlink verso un altro utente è un percorso locale non valido.
      expect((await ada.client.getProject(projectId)).repositoryImport).toMatchObject({ errorCode: 'local_repository_invalid' });
      expect(JSON.stringify(await ada.client.getProject(projectId))).not.toContain(BRUNO_CODE);
    }

    // Symlinks, anomalous paths, encodings, LFS and per-file limits, from a real working tree.
    const anomalies = await imported(ada, 'Anomalie', 'local:anomalie');
    const report = await ada.client.getRepositoryImportReport(anomalies);
    const reasonOf = (path: string | RegExp) => report.entries.find((entry) => typeof path === 'string' ? entry.path === path : path.test(entry.path))?.reason;
    expect(reasonOf('fuori.txt')).toBe('alias-outside-repository');
    expect(reasonOf('immagine.bin')).toBe('binary');
    expect(reasonOf('latin1.txt')).toBe('non-utf8-content');
    expect(reasonOf(/^nome-/)).toBe('non-utf8-path');
    expect(reasonOf(/^ctl/)).toBe('control-character-path');
    expect(reasonOf('modello.bin')).toBe('lfs-pointer-not-downloaded');
    expect(reasonOf('grande.txt')).toBe('file-too-large');
    expect(await ada.client.readRepositoryFile(anomalies, 'alias.ts')).toMatchObject({ kind: 'alias', targetPath: 'src/query.ts', content: QUERY_V1 });
    // IPOTESI: percorsi fuori dalla copia, alias esterni, esclusi e `.git` rispondono 404 come un file assente.
    for (const path of ['fuori.txt', '../../etc/passwd', '/etc/passwd', 'src/../../anomalie/src/query.ts', 'immagine.bin', '.git/config']) {
      expect(await statusOf(ada.client.readRepositoryFile(anomalies, path))).toBe(404);
    }
    expect(JSON.stringify(report)).not.toMatch(/root:x:0:0/);

    // Repository text limit (environment limit 200 000 bytes): the whole import fails with its code, nothing is published.
    const big = await readyProject(bruno, 'Limite di testo');
    await bruno.client.importRepository(big, { commandId: newCommandId(), url: `https://${PUBLIC_HOST}/team/grande.git`, reference: 'refs/heads/main' });
    await importStatus(bruno, big, 'failed');
    // IPOTESI: `repositoryMaxTextBytes` conta solo il testo incluso (i file oltre il limite per file non contano) e il superamento è `repository_content_limit`.
    expect((await bruno.client.getProject(big)).repositoryImport).toMatchObject({ errorCode: 'repository_content_limit' });
    expect((await bruno.client.getProject(big)).repositorySource).toBeNull();

    // Cancellation through the API: the held import ends `cancelled` and stays unpublished after the origin answers.
    holdSlowRepository();
    const requestsBefore = slowRequests;
    const cancelled = await readyProject(bruno, 'Annullamento API');
    try {
      await bruno.client.importRepository(cancelled, { commandId: newCommandId(), url: `https://${PUBLIC_HOST}/team/lento.git`, reference: 'refs/heads/main' });
      await expect.poll(() => slowRequests, { timeout: 60_000 }).toBeGreaterThan(requestsBefore);
      await bruno.client.cancelRepositoryImport(cancelled, { commandId: newCommandId() });
      await importStatus(bruno, cancelled, 'cancelled');
    } finally {
      releaseSlow();
    }
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect((await bruno.client.getProject(cancelled)).repositoryImport?.status).toBe('cancelled');
    expect((await bruno.client.getProject(cancelled)).repositorySource).toBeNull();
  }, 600_000);

  it('matrice documentata con prove reali, il documento dichiara la prova con screen reader NON eseguita e ne elenca i passi, pannello di simulazione integrato senza scorciatoie', async () => {
    // IPOTESI: la matrice è `docs/security-matrix.md`, una riga per controllo, prove citate come `tests/<file>.test.ts › <titolo>`.
    expect(existsSync('docs/security-matrix.md')).toBe(true);
    const matrix = readFileSync('docs/security-matrix.md', 'utf8');
    const rows = matrix.split('\n').filter((line) => line.startsWith('|') && !/^\|\s*-/.test(line));
    for (const [control, pattern] of MATRIX_CONTROLS) {
      const row = rows.find((line) => pattern.test(line.split('|')[1] ?? ''));
      expect(row, `riga «${control}»`).toBeDefined();
      const citations = [...row!.matchAll(/(tests\/[\w./-]+\.test\.ts) › ([^|`]+?)(?=\s*(?:\||;|<br>|$))/g)];
      expect(citations.length, `prove per «${control}»`).toBeGreaterThan(0);
      let realProcesses = 0;
      for (const [, file, title] of citations) {
        expect(existsSync(file!), file).toBe(true);
        const source = readFileSync(file!, 'utf8');
        expect(source, `${file} › ${title}`).toContain(`'${title!.trim()}'`);
        // Only provider, clock and Git/HTTP/DNS origins are stand-ins: never the job handlers or the prompts.
        expect(source, file).not.toMatch(/vi\.mock\(|vi\.spyOn\(/);
        if (/createTestEnvironment\(/.test(source) && /startWorker:\s*true/.test(source)) realProcesses += 1;
      }
      // IPOTESI: ogni controllo ha almeno una prova con database e worker reali (anche questo file può essere citato).
      expect(realProcesses, `prove con database e worker reali per «${control}»`).toBeGreaterThan(0);
    }

    // IPOTESI: la prova con screen reader reale sta in `docs/accessibility.md`, sezione «## Prova con screen reader». Qui non c'è un
    // lettore reale: il documento deve dire che la prova NON è eseguita, con lettore, browser, data dello stato e passi (criterio aperto).
    const accessibility = readFileSync('docs/accessibility.md', 'utf8');
    const section = /## Prova con screen reader\n([\s\S]*?)(?=\n## |$)/.exec(accessibility)?.[1] ?? '';
    expect(section).toMatch(/\b(NVDA|VoiceOver|Orca|JAWS|TalkBack)\b/);
    expect(section).toMatch(/\b(Firefox|Chrom(e|ium)|Safari|Edge)\b/);
    expect(section).toMatch(/\b20\d\d-\d\d-\d\d\b/);
    for (const topic of [/lettur/i, /importazion/i, /codice/i]) expect(section).toMatch(topic);
    expect(section).toMatch(/Stato: \*\*non eseguita\*\*/);
    expect(section).toMatch(/^Esito: non eseguita\.$/m);

    // Simulation panel: integrated in the existing repository screen for the test account with the tester view on; absent otherwise.
    // Carla, a test account with only this project: the dashboard opens one event stream per project, and with Ada's projects of the
    // earlier tests (8) an HTTP/1.1 page reaches the browser's six connections and its other requests wait (deferred finding, decisions/G22.md).
    await admin.client.updateAccount(carla.accountId, { testerViewEnabled: true });
    await carla.client.setTesterView({ active: true });
    const projectId = await readyProject(carla, 'Pannello integrato');
    const receipt = await carla.client.importRepository(projectId, { commandId: newCommandId(), url: 'local:codice' });
    await importStatus(carla, projectId, 'completed');
    const carlaPage = await openPage(carla);
    const brunoPage = await openPage(bruno);
    try {
      await carlaPage.page.goto(`/#repository-${projectId}`);
      await ui(carlaPage.page.getByTestId('qa-panel')).toBeVisible({ timeout: 15_000 });
      // IPOTESI: la schermata Repository è una delle schermate integrate del pannello QA (I20) e mostra il lavoro d'importazione.
      // Server state first (the operations the panel reads), then the DOM, with the same wait as I20 for the panel's read.
      expect((await carla.client.getTesterOperations(projectId)).jobs.map((job) => `${job.type}:${job.workId}`)).toContain(`repository_import:${receipt.workId}`);
      await expect.poll(() => carlaPage.page.getByTestId('qa-panel').getByTestId('qa-value-workId').textContent(), { timeout: 30_000 }).toBe(receipt.workId);
      await ui(carlaPage.page.getByTestId(`repository-section-${projectId}`)).toBeVisible();
      // IPOTESI: il pannello aggiunge solo nodi interattivi con nome accessibile e `data-testid`.
      expect(await unnamedOrUntagged(carlaPage.page)).toEqual([]);
      await brunoPage.page.goto('/');
      await ui(brunoPage.page.getByRole('heading').first()).toBeVisible({ timeout: 15_000 });
      await ui(brunoPage.page.getByTestId('qa-panel')).toHaveCount(0);
      await ui(brunoPage.page.getByTestId('qa-simulations')).toHaveCount(0);
    } finally {
      await carlaPage.context.close();
      await brunoPage.context.close();
    }
    // No production shortcut: an ordinary account cannot arm a simulation through the API.
    const brunoProject = await readyProject(bruno, 'Senza simulazioni');
    const refused = await bruno.client.simulateProviderOutcome({ commandId: newCommandId(), projectId: brunoProject, role: 'tutor', outcome: 'provider_failure' }).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(MentatApiError);
    expect(refused).toMatchObject({ status: 403, code: 'simulation_not_allowed' });
  }, 300_000);
});
