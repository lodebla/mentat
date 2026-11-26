// File: tests/F24-acceptance.test.ts
// Acceptance test scritto PRIMA dell'implementazione di F24, solo da ticket e spec; l'implementer può adattarlo annotando le modifiche in
// decisions/F24.md, senza indebolirlo. Comprende le asserzioni spostate da I16 (acceptance/F24/F24-from-I16.md) e da F23 (M2).
//
// Reali (integration/mvp): web, worker, Postgres, orologio iniettato spostato da `environment.restart()`; Contenuti (I13, `POST
// <origine>/v1/content`, 422 = rifiuto esplicito) e rimozioni (I16, `POST /api/commands/request_telemetry_deletion`,
// `GET /api/telemetry/sent` con `sent[].status`, `notSent`, `deletionRequests[].local|remote`); export F22
// (`requestDataExport`, `getDataExport` → `completed`, `<exportDirectory>/<exportId>.zip`); cancellazione F23
// (`POST /api/commands/request_account_deletion { password, confirm, immediate }`, `mentat deletion-log --json` con `kind`
// `account_deletion_requested|cancelled|completed`); `mentat erase --project`; allegati G16 (`archiveAttachment`, `status`
// `active|archived|deleted`, `contentUrl`, cancellazione del contenuto dopo `restoreWindowDays` = 30 dal worker); chiave master
// (`GET /api/admin/secrets` → `keyState` `ready|missing|wrong|unreadable`, `credentialCount`; `mentat secrets recover --reload` e
// `--discard --confirm=DISCARD_CREDENTIALS`; scrittura di una credenziale bloccata con 503); migrazioni registrate in
// `mentat_schema_migrations` (tabella documentata in docs/development.md); `/ready`; compose con servizi `app` e `worker`.
// CLI e superfici ipotizzate (adattare senza indebolire i comportamenti verificati):
// - `mentat dump --output <file>`: un file che contiene il database e il registro minimo, mai la chiave master;
// - `mentat restore --input <file> [--latest-backup <file>] --json` (a servizi fermi): prepara un database temporaneo, unisce il registro
//   del dump, quello attivo e quello del backup più recente indicato, applica cancellazioni e scadenze e solo dopo sostituisce il database
//   di `DATABASE_URL`; stampa `{ status: 'restored', applied: {...} }`; un dump non apribile in sicurezza esce con codice ≠ 0 e lascia
//   intatto il database attivo;
// - `mentat backups expire --dir <cartella>`: rimuove i dump più vecchi di 90 giorni (data di creazione scritta nel dump, orologio
//   iniettato);
// - `mentat update --json`: migrazioni sotto lo stesso advisory lock di `pnpm db:migrate` (chiave 475839102), rifiuto con codice ≠ 0
//   se un heartbeat di un'altra versione ha meno di 30 s o se lo schema è più nuovo della versione; stampa
//   `{ status: 'updated', applied, backup: 'not_performed', modelsReverificationRequired: true, volumes: {...} }`;
// - runtime: il worker con schema più vecchio non stampa `WORKER_READY` finché lo schema non è aggiornato; con schema più nuovo esce;
//   `/ready` risponde 503 in entrambi i casi.
// Interventi diretti sul database: solo righe di `mentat_schema_migrations` (simulano uno schema più vecchio o più nuovo) e la lettura
// «tablesHolding» di F23 (ciò che l'operatore troverebbe nel database).
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Account = { email: string; password: string; cookie: string; client: MentatClient; accountId: string };
type ContentRecord = { copyId: string; subject: string } & Record<string, unknown>;
type Delivery = { path: string; body: string; status: number };
type LogEntry = { entryId: string; kind: string; objectId: string; at: string };
type SentView = { subject: string | null; sent: { copyId?: string; status: string }[]; notSent: { copyId: string; status: string }[]; deletionRequests: { requestId: string; local: string; remote: string }[] };
type Study = { projectId: string; sessionId: string };

const DAY = 86_400_000;
const START = Date.parse('2026-05-04T09:00:00.000Z');
const TUTOR_MODEL = 'f24-tutor-model';
const QUIET_MS = 6_000;
const MIGRATION_LOCK = 475839102;
const ADA_SENT = 'adaInviato_f24_a1';
const ADA_FILE = 'APPUNTI DI ADA f24_b2: non devono tornare.\n';
const BRUNO_ERASED_EARLY = 'brunoCancellatoPrima_f24_c3';
const BRUNO_ERASED = 'brunoCancellato_f24_d4';
const BRUNO_KEPT = 'brunoConservato_f24_e5';
const BRUNO_FILE = 'APPUNTI DI BRUNO f24_f6: allegato archiviato e scaduto.\n';
const CARA_SENT = 'caraInviato_f24_g7';
const CARA_DUMPED = 'caraNelDump_f24_h8';

let nowMs = START;
let environment: TestEnvironment | undefined;
let collectorOrigin = '';
let providerUrl = '';
let contentMode: 'ok' | 'refuse' = 'ok';
const deliveries: Delivery[] = [];
const tutorRequests: string[] = [];
/** Shared by the tests in order: the dumps, a copy of the first machine's key and what the first test learned. */
const shared = { directory: '', backups: '', earlyDump: '', latestDump: '', keyCopy: '', brunoKept: undefined as Study | undefined, brunoAttachmentId: '', erasedProjects: [] as string[], adaAccountId: '' };

const person = (name: string): Account => ({ email: `f24-${name}@example.test`, password: `a-long-f24-${name}-password`, cookie: '', client: undefined as unknown as MentatClient, accountId: '' });
const admin = person('admin');
const ada = person('ada');
const bruno = person('bruno');
const cara = person('cara');
const accounts = [admin, ada, bruno, cara];

function connect(account: Account, target = environment!): void {
  account.client = new MentatClient({
    baseUrl: target.baseUrl!,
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

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { model: string; tools?: { function: { name: string } }[] };
    if (input.model !== TUTOR_MODEL) { response.writeHead(400).end('Unexpected.'); return; }
    tutorRequests.push(body);
    const marker = [...body.matchAll(/([A-Za-z]+_f24_[a-z]\d)/g)].at(-1)?.[1] ?? 'nessuno';
    const call = { name: 'explain', arguments: JSON.stringify({ conceptId: 'node-a', intent: 'Spiegare', presentation: { message: `Risposta a ${marker}` } }) };
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'f24', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-0', type: 'function', function: call }] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

const collector = createServer((request, response) => {
  const parts: Buffer[] = [];
  request.on('data', (part: Buffer) => { parts.push(part); });
  request.on('end', () => {
    const body = Buffer.concat(parts).toString('utf8');
    const path = request.url ?? '';
    const status = path.endsWith('/v1/content') && contentMode === 'refuse' ? 422 : 200;
    deliveries.push({ path, body, status });
    response.writeHead(status, { 'content-type': 'application/json' }).end('{}');
  });
});

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

const contentRecords = (filter: (status: number) => boolean) => deliveries.filter(({ path, status }) => path.endsWith('/v1/content') && filter(status))
  .flatMap(({ body }) => (JSON.parse(body) as { records: ContentRecord[] }).records);
const recordWith = (marker: string, filter: (status: number) => boolean = (status) => status < 300) => contentRecords(filter).find((record) => JSON.stringify(record).includes(marker));

async function configure(target: TestEnvironment): Promise<void> {
  await target.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
  const credentials = JSON.parse(await target.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  await admin.client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: TUTOR_MODEL,
    endpointCredentialId: credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {} });
}

/** Moves the injected clock; accounts that can still log in get a fresh session. */
async function travelTo(instant: number, target = environment!): Promise<void> {
  nowMs = instant;
  await target.restart();
  for (const account of accounts) {
    account.cookie = '';
    connect(account, target);
    await account.client.login({ identifier: account.email, password: account.password }).catch(() => undefined);
  }
}

async function study(account: Account, topic: string): Promise<Study> {
  const { projectId } = await account.client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Procedere', expectedCapabilities: 'Spiegare' } });
  await expect.poll(async () => (await account.client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  const snapshot = await account.client.getProject(projectId);
  const activation = await account.client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: snapshot.focus.activationVersion, nodeId: 'node-a' });
  return { projectId, sessionId: activation.refs.sessionId! };
}

const tutorTexts = async (account: Account, projectId: string) => ((await account.client.getProject(projectId)).conversation?.entries ?? [])
  .filter((entry) => entry.author === 'tutor').map((entry) => entry.text);

async function say(account: Account, { projectId, sessionId }: Study, text: string, attachment?: string, wait = true): Promise<void> {
  const before = (await tutorTexts(account, projectId)).length;
  const version = (await account.client.getProject(projectId)).focus.activationVersion;
  await account.client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text,
    ...(attachment ? { attachments: [{ name: 'appunti.md', contentBase64: Buffer.from(attachment).toString('base64') }] } : {}) });
  if (wait) await expect.poll(async () => (await tutorTexts(account, projectId)).length, { timeout: 30_000 }).toBeGreaterThan(before);
}

const call = (target: TestEnvironment, path: string, cookie: string, init: RequestInit = {}) => fetch(`${target.baseUrl}${path}`, {
  ...init, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...(init.headers ?? {}) },
});
const loginStatus = async (target: TestEnvironment, account: Account) => (await call(target, '/api/auth/login', '', { method: 'POST', body: JSON.stringify({ identifier: account.email, password: account.password }) })).status;
async function sentView(target: TestEnvironment, account: Account): Promise<SentView> {
  const response = await call(target, '/api/telemetry/sent', account.cookie);
  expect(response.status).toBe(200);
  return await response.json() as SentView;
}
const deletionLog = async (target: TestEnvironment) => JSON.parse(await target.runCli(['deletion-log', '--json'])) as LogEntry[];
const vaultStatus = async (target: TestEnvironment) => (await (await call(target, '/api/admin/secrets', admin.cookie)).json()) as { keyState: string; credentialCount: number };

/** Every table whose rows, cast to text, hold the needle (F23): what an operator would still find in the database. */
async function tablesHolding(target: TestEnvironment, needle: string): Promise<string[]> {
  const database = createDatabase(target.databaseUrl);
  try {
    const tables = (await database.pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")).rows;
    const found: string[] = [];
    for (const { table_name: table } of tables) {
      const hit = await database.pool.query(`SELECT 1 FROM "${table}" t WHERE t::text LIKE $1 LIMIT 1`, [`%${needle}%`]);
      if (hit.rowCount) found.push(table);
    }
    return found;
  } finally {
    await database.pool.end();
  }
}

/** Stops web and worker, as the documented procedure requires before a restore. */
async function stopServices(target: TestEnvironment): Promise<void> {
  await target.killWeb();
  await target.stopWorkersGracefully();
}

/** Runs the CLI and returns the exit code with the output, without throwing (the harness `runCli` rejects on a non-zero exit). */
async function cliOutcome(target: TestEnvironment, args: string[]): Promise<{ ok: boolean; output: string }> {
  try { return { ok: true, output: await target.runCli(args) }; } catch (error) { return { ok: false, output: String(error) }; }
}

/** A process of another build version against the same database: the harness environment, with its own build file. */
function processEnvironment(target: TestEnvironment, version: string): NodeJS.ProcessEnv {
  const buildFile = join(shared.directory, `build-${version}.json`);
  writeFileSync(buildFile, JSON.stringify({ repositoryUrl: 'https://example.test/mentat', commit: '', version }));
  return { ...process.env, DATABASE_URL: target.databaseUrl, MENTAT_MASTER_KEY_FILE: target.masterKeyFile, MENTAT_EXPORT_DIR: target.exportDirectory,
    MENTAT_BUILD_INFO_FILE: buildFile, MENTAT_TEST_MODE: '1', MENTAT_TEST_NOW: new Date(nowMs).toISOString(), MENTAT_DEPLOYMENT_MODE: 'self-hosted' };
}
function startWorkerProcess(target: TestEnvironment, version: string): { child: ChildProcess; output: () => string } {
  const child = spawn(process.execPath, ['--import', 'tsx', resolve('apps/worker/src/main.ts')], { env: processEnvironment(target, version), stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout!.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
  child.stderr!.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
  return { child, output: () => output };
}
async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit');
  child.kill('SIGKILL');
  await exit;
}
async function migrationRows(target: TestEnvironment, statement: string, params: unknown[] = []): Promise<string[]> {
  const database = createDatabase(target.databaseUrl, 1);
  try {
    await database.pool.query(statement, params);
    return (await database.pool.query<{ name: string }>('SELECT name FROM mentat_schema_migrations ORDER BY name')).rows.map(({ name }) => name);
  } finally {
    await database.pool.end();
  }
}

describe('F24 acceptance: backup e restore che riapplicano il registro, chiave separata, aggiornamento con fermo e una sola versione', () => {
  beforeAll(async () => {
    collectorOrigin = `http://127.0.0.1:${await listen(collector)}`;
    providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
    shared.directory = mkdtempSync(join(tmpdir(), 'mentat-f24-'));
    shared.backups = join(shared.directory, 'backups');
    mkdirSync(shared.backups);
    environment = await createTestEnvironment({
      startWeb: true, startWorker: true, clock: { now: () => new Date(nowMs) }, telemetryDestination: collectorOrigin,
      limits: { contentTelemetryIntervalSeconds: 1, qualityTelemetryIntervalSeconds: 1, qualityMinimumLearners: 1 },
    });
    connect(admin);
    await admin.client.bootstrap({ code: await createBootstrapCode(environment), email: admin.email, password: admin.password, birthYear: 1985 });
    await configure(environment);
    await admin.client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: true, content: true } });
    for (const learner of [ada, bruno, cara]) {
      learner.accountId = (await admin.client.createAccount({ email: learner.email, password: learner.password, birthYear: 1994 })).accountId;
      connect(learner);
      await learner.client.login({ identifier: learner.email, password: learner.password });
      for (const disclosure of await learner.client.getProviderDisclosures()) await learner.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
      await learner.client.saveTelemetryPreferences({ account: { quality: true, content: true } });
    }
    shared.adaAccountId = ada.accountId;
  }, 240_000);

  afterAll(async () => {
    await environment?.close();
    for (const server of [provider, collector]) if (server.listening) { server.closeAllConnections(); const closed = once(server, 'close'); server.close(); await closed; }
    if (shared.directory) rmSync(shared.directory, { recursive: true, force: true });
  }, 60_000);

  /**
   * The scenario up to the second dump, shared by the three tests and prepared once by whichever runs first, so that each test also runs
   * alone (`-t`). It runs inside a test body: `expect.poll` stays out of the hooks.
   */
  let prepared: ReturnType<typeof prepareDumps> | undefined;
  const prepare = () => (prepared ??= prepareDumps());
  async function prepareDumps() {
    const target = environment!;
    // Before the first dump: a targeted erase, so the dump itself carries a register entry.
    const early = await study(bruno, 'Progetto cancellato prima del dump');
    await say(bruno, early, `Prima ${BRUNO_ERASED_EARLY}`);
    await target.runCli(['erase', '--project', early.projectId]);
    // Ada: a sent Content copy, an attachment, a ready export.
    const adaStudy = await study(ada, 'Ada prima del dump');
    await say(ada, adaStudy, `Inviato ${ADA_SENT}`, ADA_FILE);
    await expect.poll(() => recordWith(ADA_SENT)?.copyId ?? null, { timeout: 30_000 }).not.toBeNull();
    const adaExport = await ada.client.requestDataExport({ commandId: newCommandId() });
    await expect.poll(async () => (await ada.client.getDataExport())?.status, { timeout: 60_000 }).toBe('completed');
    // Bruno: a project erased after the dump, one kept with an attachment archived now (it expires after 30 days).
    const erased = await study(bruno, 'Progetto cancellato dopo il dump');
    await say(bruno, erased, `Da cancellare ${BRUNO_ERASED}`);
    const kept = await study(bruno, 'Progetto conservato');
    await say(bruno, kept, `Da conservare ${BRUNO_KEPT}`, BRUNO_FILE);
    const attachment = (await bruno.client.getProject(kept.projectId)).attachments!.find(({ name }) => name === 'appunti.md')!;
    await bruno.client.archiveAttachment(kept.projectId, { commandId: newCommandId(), attachmentId: attachment.attachmentId });
    // Cara: one copy sent, one refused (422) and still waiting when the dump is taken.
    const caraStudy = await study(cara, 'Cara prima del dump');
    await say(cara, caraStudy, `Inviato ${CARA_SENT}`);
    await expect.poll(() => recordWith(CARA_SENT)?.copyId ?? null, { timeout: 30_000 }).not.toBeNull();
    const caraSent = recordWith(CARA_SENT)!;
    contentMode = 'refuse';
    await say(cara, caraStudy, `Nel dump ${CARA_DUMPED}`);
    await expect.poll(() => deliveries.some(({ body, status }) => status === 422 && body.includes(CARA_DUMPED)), { timeout: 30_000 }).toBe(true);

    // The dump: the register in it, the master key never.
    shared.earlyDump = join(shared.backups, 'early.dump');
    await target.runCli(['dump', '--output', shared.earlyDump]);
    const dumpBytes = readFileSync(shared.earlyDump);
    const keyring = JSON.parse(readFileSync(target.masterKeyFile, 'utf8')) as { keys: { key?: string; material?: string }[] } & Record<string, unknown>;
    // IPOTESI: il materiale della chiave è nei campi stringa lunghi del keyring (base64); nessuno compare nel dump.
    const keyMaterial = JSON.stringify(keyring).match(/[A-Za-z0-9+/=_-]{40,}/g) ?? [];
    expect(keyMaterial.length).toBeGreaterThan(0);
    for (const material of keyMaterial) expect(dumpBytes.includes(Buffer.from(material))).toBe(false);
    shared.keyCopy = join(shared.directory, 'master-key.copy.json');
    copyFileSync(target.masterKeyFile, shared.keyCopy);

    // After the dump: Ada deletes her account at once, Bruno erases a project, Cara asks for the removal of her copies, the archived
    // attachment expires.
    const deletion = await call(target, '/api/commands/request_account_deletion', ada.cookie, { method: 'POST', body: JSON.stringify({ commandId: newCommandId(), password: ada.password, confirm: true, immediate: true }) });
    expect(deletion.status).toBe(202);
    await expect.poll(() => loginStatus(target, ada), { timeout: 60_000 }).toBe(401);
    await expect.poll(async () => (await deletionLog(target)).some(({ kind }) => kind === 'account_deletion_completed'), { timeout: 60_000 }).toBe(true);
    await target.runCli(['erase', '--project', erased.projectId]);
    const caraRequest = await (await call(target, '/api/commands/request_telemetry_deletion', cara.cookie, { method: 'POST', body: JSON.stringify({ commandId: newCommandId() }) })).json() as { requestId: string };
    await expect.poll(async () => (await sentView(target, cara)).deletionRequests.find(({ requestId }) => requestId === caraRequest.requestId)?.local ?? null, { timeout: 30_000 }).toBe('removed');
    expect((await sentView(target, cara)).notSent).toEqual([]);
    await travelTo(START + 31 * DAY);
    await expect.poll(async () => (await bruno.client.getProject(kept.projectId)).attachments!.find(({ attachmentId }) => attachmentId === attachment.attachmentId)?.status, { timeout: 60_000 }).toBe('deleted');
    shared.latestDump = join(shared.backups, 'latest.dump');
    await target.runCli(['dump', '--output', shared.latestDump]);
    const keptEntries = (await bruno.client.getProject(kept.projectId)).conversation!.entries.length;
    const logBefore = await deletionLog(target);
    shared.brunoKept = kept;
    shared.brunoAttachmentId = attachment.attachmentId;
    shared.erasedProjects = [early.projectId, erased.projectId];
    return { early, erased, kept, attachment, adaExport, caraSent, caraRequest, dumpBytes, keptEntries, logBefore };
  }

  it('restore di un dump precedente: registro applicato prima dell’apertura, nulla ricompare, copie telemetriche restano rimosse; restore non sicuro rifiutato; backup a 90 giorni', async () => {
    const target = environment!;
    const { early, erased, kept, attachment, adaExport, caraSent, caraRequest, dumpBytes, keptEntries, logBefore } = await prepare();

    // Restore of the earlier dump, services stopped. The register is applied before anything opens: workers start only afterwards.
    await stopServices(target);
    const restored = JSON.parse(await target.runCli(['restore', '--input', shared.earlyDump, '--json'])) as { status: string };
    // IPOTESI: forma dell'esito JSON di `mentat restore`.
    expect(restored.status).toBe('restored');
    contentMode = 'ok';
    const before = deliveries.length;
    await travelTo(START + 32 * DAY);
    await delay(QUIET_MS);

    // Ada's account is deleted again (F23 M2): no login, no data, no export, no attachment, no personal credential, nothing sent.
    expect(await loginStatus(target, ada)).toBe(401);
    expect((await admin.client.listAccounts()).some(({ email }) => email === ada.email)).toBe(false);
    for (const needle of [ada.accountId, ada.email, ADA_SENT, 'APPUNTI DI ADA', adaExport.exportId]) expect(await tablesHolding(target, needle), needle).toEqual([]);
    expect(readdirSync(target.exportDirectory).filter((file) => file.startsWith(adaExport.exportId))).toEqual([]);
    // Targeted erasures and the expired attachment stay applied; Bruno's kept project is intact.
    for (const projectId of [early.projectId, erased.projectId]) expect((await call(target, `/api/projects/${projectId}`, bruno.cookie)).status).toBe(404);
    for (const needle of [BRUNO_ERASED_EARLY, BRUNO_ERASED, 'APPUNTI DI BRUNO']) expect(await tablesHolding(target, needle), needle).toEqual([]);
    const keptAttachment = (await bruno.client.getProject(kept.projectId)).attachments!.find(({ attachmentId }) => attachmentId === attachment.attachmentId)!;
    expect(keptAttachment.status).toBe('deleted');
    expect(keptAttachment.contentUrl).toBeUndefined();
    expect((await bruno.client.getProject(kept.projectId)).conversation!.entries.length).toBe(keptEntries);
    expect((await tutorTexts(bruno, kept.projectId)).some((text) => text.includes(BRUNO_KEPT))).toBe(true);
    // Telemetry: the copies named by Cara's request stay removed; nothing of the dump leaves again; Ada's copies never come back.
    const after = deliveries.slice(before).filter(({ path }) => path.endsWith('/v1/content') || path.endsWith('/v1/quality'));
    for (const needle of [CARA_DUMPED, caraSent.copyId, ADA_SENT]) expect(after.filter(({ body }) => body.includes(needle)), needle).toEqual([]);
    const caraView = await sentView(target, cara);
    expect(caraView.notSent).toEqual([]);
    expect(caraView.deletionRequests.find(({ requestId }) => requestId === caraRequest.requestId)).toMatchObject({ local: 'removed' });
    expect(caraView.deletionRequests.find(({ requestId }) => requestId === caraRequest.requestId)?.remote).not.toBe('confirmed');
    expect(caraView.sent.find(({ copyId }) => copyId === caraSent.copyId)?.status).toBe('deletion_requested');
    // The register is kept whole: the active entries are still there after the restore.
    const logAfter = await deletionLog(target);
    for (const entry of logBefore) expect(logAfter.map(({ entryId }) => entryId), entry.kind).toContain(entry.entryId);

    // A dump that cannot be opened safely is refused and the active database stays as it is.
    const broken = join(shared.directory, 'broken.dump');
    writeFileSync(broken, dumpBytes.subarray(0, Math.floor(dumpBytes.length / 2)));
    await stopServices(target);
    const refused = await cliOutcome(target, ['restore', '--input', broken, '--json']);
    expect(refused.ok).toBe(false);
    await travelTo(START + 32 * DAY);
    expect((await tutorTexts(bruno, kept.projectId)).some((text) => text.includes(BRUNO_KEPT))).toBe(true);
  }, 1_200_000);

  it('altra macchina: dump e chiave separati; senza chiave si avvia bloccata con motivo; ripristino del file o scarto delle sole credenziali; registro dal dump e dal backup più recente', async () => {
    await prepare();
    let machineNow = START + 2 * DAY;
    const other = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => new Date(machineNow) }, telemetryDestination: collectorOrigin,
      limits: { contentTelemetryIntervalSeconds: 1, qualityTelemetryIntervalSeconds: 1, qualityMinimumLearners: 1 } });
    try {
      // The new machine has the dumps, not the key: its own key file is removed before the restore.
      await stopServices(other);
      rmSync(other.masterKeyFile, { force: true });
      await other.runCli(['restore', '--input', shared.earlyDump, '--latest-backup', shared.latestDump, '--json']);
      await other.restart();
      for (const account of accounts) { account.cookie = ''; connect(account, other); await account.client.login({ identifier: account.email, password: account.password }).catch(() => undefined); }

      // The register comes from the old dump (the early erase), from the most recent backup (Ada, the later erase, the expired
      // attachment) and is applied although this machine's own register is empty and its clock is before the 30 days.
      expect(await loginStatus(other, ada)).toBe(401);
      expect(await tablesHolding(other, shared.adaAccountId)).toEqual([]);
      for (const projectId of shared.erasedProjects) expect((await call(other, `/api/projects/${projectId}`, bruno.cookie)).status).toBe(404);
      const attachment = (await bruno.client.getProject(shared.brunoKept!.projectId)).attachments!.find(({ attachmentId }) => attachmentId === shared.brunoAttachmentId)!;
      expect(attachment.status).toBe('deleted');
      expect(await tablesHolding(other, 'APPUNTI DI BRUNO')).toEqual([]);
      const log = await deletionLog(other);
      expect(log.some(({ kind }) => kind === 'account_deletion_completed')).toBe(true);

      // No key: the app starts, the functions that need secrets are blocked with an explicit reason, pedagogical data readable.
      expect((await vaultStatus(other)).keyState).toBe('missing');
      const blocked = await call(other, '/api/admin/credentials', admin.cookie, { method: 'PUT', body: JSON.stringify({ kind: 'provider_api_key', provider: 'openai', value: 'another-key' }) });
      expect(blocked.status).toBe(503);
      // IPOTESI: il motivo del blocco nomina la chiave.
      expect(await blocked.text()).toMatch(/key|chiave/i);
      expect((await tutorTexts(bruno, shared.brunoKept!.projectId)).some((text) => text.includes(BRUNO_KEPT))).toBe(true);
      const requestsBefore = tutorRequests.length;
      await say(bruno, shared.brunoKept!, 'Messaggio senza chiave', undefined, false);
      await delay(QUIET_MS);
      expect(tutorRequests.length).toBe(requestsBefore);
      expect(existsSync(other.masterKeyFile)).toBe(false);

      // Option 1: the key file is restored; the credentials work again.
      copyFileSync(shared.keyCopy, other.masterKeyFile);
      await other.runCli(['secrets', 'recover', '--reload']);
      expect((await vaultStatus(other)).keyState).toBe('ready');
      await say(bruno, shared.brunoKept!, 'Messaggio con la chiave');
      expect(tutorRequests.length).toBeGreaterThan(requestsBefore);

      // Option 2: the key is lost for good; only the credentials are discarded, with a new key; the pedagogical data stay.
      const entries = (await bruno.client.getProject(shared.brunoKept!.projectId)).conversation!.entries.length;
      rmSync(other.masterKeyFile);
      machineNow += DAY;
      await other.restart();
      for (const account of [admin, bruno]) { account.cookie = ''; connect(account, other); await account.client.login({ identifier: account.email, password: account.password }); }
      expect((await vaultStatus(other)).keyState).toBe('missing');
      await other.runCli(['secrets', 'recover', '--discard', '--confirm=DISCARD_CREDENTIALS']);
      expect(await vaultStatus(other)).toMatchObject({ keyState: 'ready', credentialCount: 0 });
      expect(JSON.parse(await other.runCli(['credentials', 'list-instance']))).toEqual([]);
      expect((await bruno.client.getProject(shared.brunoKept!.projectId)).conversation!.entries.length).toBe(entries);
    } finally {
      await other.close();
      for (const account of accounts) { account.cookie = ''; connect(account); await account.client.login({ identifier: account.email, password: account.password }).catch(() => undefined); }
    }

    // Backups expire within 90 days: past it, the early dump is gone, the latest is kept.
    await travelTo(START + 91 * DAY);
    // IPOTESI: comando `mentat backups expire` sulla cartella dei dump.
    await environment!.runCli(['backups', 'expire', '--dir', shared.backups]);
    expect(existsSync(shared.earlyDump)).toBe(false);
    expect(existsSync(shared.latestDump)).toBe(true);
  }, 1_200_000);

  it('mentat update: advisory lock, heartbeat di altra versione, schema vecchio attende e nuovo rifiutato, nessun backup o suite modelli implicita, volumi preservati', async () => {
    const target = environment!;
    await prepare();
    const keyBefore = readFileSync(target.masterKeyFile);
    const exportsBefore = readdirSync(target.exportDirectory).sort();
    const backupsBefore = readdirSync(shared.backups).sort();
    const requestsBefore = tutorRequests.length;
    const kept = shared.brunoKept!;
    const entries = (await bruno.client.getProject(kept.projectId)).conversation!.entries.length;
    await stopServices(target);

    // The same image: migrations under the advisory lock; a held lock makes the update wait instead of migrating alongside.
    const database = createDatabase(target.databaseUrl, 1);
    const holder = await database.pool.connect();
    try {
      await holder.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
      let finished = false;
      const waiting = cliOutcome(target, ['update', '--json']).then((outcome) => { finished = true; return outcome; });
      await delay(5_000);
      // IPOTESI: `mentat update` usa la stessa chiave dell'advisory lock delle migrazioni.
      expect(finished).toBe(false);
      await holder.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK]);
      const outcome = await waiting;
      expect(outcome.ok).toBe(true);
      const report = JSON.parse(outcome.output) as Record<string, unknown>;
      // No implicit backup, no model suite: the need to verify again is reported.
      // IPOTESI: forma del rapporto di `mentat update`.
      expect(report).toMatchObject({ status: 'updated', backup: 'not_performed', modelsReverificationRequired: true });
      // IPOTESI: il rapporto dichiara i volumi conservati.
      expect(report.volumes).toMatchObject({ keyring: 'preserved', exports: 'preserved' });
    } finally {
      holder.release();
      await database.pool.end();
    }
    expect(readdirSync(shared.backups).sort()).toEqual(backupsBefore);
    expect(tutorRequests.length).toBe(requestsBefore);
    // Two updates at once: both end, neither applies a migration twice.
    const names = await migrationRows(target, 'SELECT 1');
    const both = await Promise.all([cliOutcome(target, ['update', '--json']), cliOutcome(target, ['update', '--json'])]);
    expect(both.map(({ ok }) => ok)).toEqual([true, true]);
    expect(await migrationRows(target, 'SELECT 1')).toEqual(names);

    // A heartbeat of another version younger than 30 seconds prevents the migration.
    const next = startWorkerProcess(target, '0.0.1-next');
    try {
      await expect.poll(() => next.output(), { timeout: 60_000 }).toMatch(/WORKER_READY/);
      const blocked = await cliOutcome(target, ['update', '--json']);
      expect(blocked.ok).toBe(false);
      // IPOTESI: il rifiuto nomina la versione dell'heartbeat.
      expect(blocked.output).toContain('0.0.1-next');
    } finally {
      await stopProcess(next.child);
    }
    // The heartbeat left by the killed process ages on the injected clock: 31 seconds later the update migrates again.
    await travelTo(nowMs + 31_000);
    await stopServices(target);
    expect((await cliOutcome(target, ['update', '--json'])).ok).toBe(true);

    // An older schema: the runtime waits, not ready; a newer schema: refused, and the update points to the restore.
    const last = names.at(-1)!;
    await migrationRows(target, 'DELETE FROM mentat_schema_migrations WHERE name = $1', [last]);
    const waitingWorker = startWorkerProcess(target, '0.0.0-test');
    try {
      await delay(8_000);
      // IPOTESI: «attende» = il worker resta vivo senza dichiararsi pronto.
      expect(waitingWorker.output()).not.toMatch(/WORKER_READY/);
      expect(waitingWorker.child.exitCode).toBeNull();
      await migrationRows(target, 'INSERT INTO mentat_schema_migrations (name, applied_at) VALUES ($1, now())', [last]);
      await expect.poll(() => waitingWorker.output(), { timeout: 60_000 }).toMatch(/WORKER_READY/);
    } finally {
      await stopProcess(waitingWorker.child);
    }
    await migrationRows(target, "INSERT INTO mentat_schema_migrations (name, applied_at) VALUES ('9999_F24_future.sql', now())");
    try {
      const newer = startWorkerProcess(target, '0.0.0-test');
      try {
        await expect.poll(() => newer.child.exitCode, { timeout: 60_000 }).not.toBeNull();
        // IPOTESI: «rifiutato» = il processo esce con errore.
        expect(newer.child.exitCode).not.toBe(0);
        expect(newer.output()).not.toMatch(/WORKER_READY/);
      } finally {
        await stopProcess(newer.child);
      }
      // The web app does not serve incompatible contracts: it does not start.
      // IPOTESI: la web app con schema più nuovo non si dichiara pronta (avvio fatale, come la spec per lo schema incompatibile).
      await expect(target.restart()).rejects.toThrow();
      const downgrade = await cliOutcome(target, ['update', '--json']);
      expect(downgrade.ok).toBe(false);
      // IPOTESI: il rifiuto indica il restore del dump precedente come unica via di downgrade.
      expect(downgrade.output).toMatch(/restore/i);
    } finally {
      await migrationRows(target, "DELETE FROM mentat_schema_migrations WHERE name = '9999_F24_future.sql'");
    }

    // Volumes kept: key file, exports and data untouched by the update.
    await travelTo(nowMs);
    expect(readFileSync(target.masterKeyFile).equals(keyBefore)).toBe(true);
    expect(readdirSync(target.exportDirectory).sort()).toEqual(exportsBefore);
    expect((await bruno.client.getProject(kept.projectId)).conversation!.entries.length).toBe(entries);
    expect((await fetch(`${target.baseUrl}/ready`)).status).toBe(200);

    // Compose: web app and worker start only after the update service succeeds; backups are not mounted in the ordinary runtime.
    const compose = readFileSync('compose.yaml', 'utf8');
    const service = (name: string) => compose.split(/\n(?=  [a-z][\w-]*:\n)/).find((block) => block.startsWith(`  ${name}:`)) ?? '';
    const updater = compose.split(/\n(?=  [a-z][\w-]*:\n)/).find((block) => /command:.*mentat.*update/.test(block)) ?? '';
    expect(updater).not.toBe('');
    expect(updater).not.toMatch(/pg_dump|dump/);
    const updaterName = updater.trim().split(':')[0]!;
    for (const name of ['app', 'worker']) {
      expect(service(name), name).toMatch(new RegExp(`${updaterName}:\\n\\s+condition: service_completed_successfully`));
      expect(service(name), name).not.toMatch(/backup/i);
    }
    // Documentation: preliminary dump and downtime, backup expiry distinct from active removal, the limit of the register.
    const documentation = readFileSync('docs/development.md', 'utf8');
    expect(documentation).toMatch(/mentat restore/);
    expect(documentation).toMatch(/mentat update/);
    // IPOTESI: formulazioni della documentazione.
    expect(documentation).toMatch(/dump[^.]*prima[^.]*aggiorn|prima[^.]*aggiorn[^.]*dump/i);
    expect(documentation).toMatch(/scadenza dei backup/i);
    expect(documentation).toMatch(/tutti i registri più recenti|tutti i backup più recenti/i);
  }, 1_200_000);
});
