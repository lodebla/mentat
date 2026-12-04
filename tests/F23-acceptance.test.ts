// File: tests/F23-acceptance.test.ts
// Comprende le asserzioni spostate da I16 (acceptance/F23/F23-from-I16.md), aggiornate a I16 finale.
//
// Reali (integration/mvp): web, worker, Postgres, orologio iniettato spostato da `environment.restart()`; telemetria Contenuti (I13,
// `POST <origine>/v1/content`) e richieste di rimozione (I16, `POST <origine>/v1/deletions { requestId, subject, copyIds }`, 2xx →
// `delivered_unconfirmed`, 5xx/rete → incerto e ritentato, 4xx → rifiuto); export personale (F22: `POST /api/commands/request_data_export`,
// `GET /api/account/data-export`, file `<exportDirectory>/<exportId>.zip`); allegati in `send_tutor_message` (G14), `contentUrl`;
// `mentat retention apply`; SSE di progetto con controllo `closed` previsto dalla spec.
// API verificate:
// - GET /api/account/deletion → { status: 'none', exportProposal: { command: 'request_data_export' }, graceDays } (una richiesta revoca le
//   sessioni e blocca il login, quindi con una sessione lo stato è sempre `none`; la richiesta pendente la dice il login, 403 `account_closing`);
// - POST /api/commands/request_account_deletion { commandId, password, confirm: true, immediate?: true } → 202
//   { status: 'accepted', requestId, deleteAfter | null, cancelCode | null } (null per «Cancella subito»; dalla bozza di I16; codice
//   monouso di annullamento solo per la richiesta del learner con periodo di attesa, review M1);
// - POST /api/admin/accounts/:accountId/deletion { commandId, confirm: true } → 202 { status: 'accepted', requestId, deleteAfter }
//   (solo self-hosted, solo amministratore, nessun dato dell'account nella risposta);
// - POST /api/account/deletion/cancel { identifier, cancelCode } oppure { identifier, password } (senza sessione: è l'unico percorso per
//   un learner che ha chiesto; 401 uguale per account assente, senza richiesta propria o credenziali errate, review M1) e
//   DELETE /api/admin/accounts/:accountId/deletion (per la richiesta dell'amministratore) → 200 { status: 'cancelled' };
// - `mentat deletion-log --json` → voci del registro minimo { entryId, kind, objectId, at } con `kind` in
//   'account_deletion_requested' | 'account_deletion_cancelled' | 'account_deletion_completed' | 'telemetry_request' | …;
// - GET /api/admin/telemetry-deletions → [{ requestId, origin, requestedAt, local, remote }] (stato delle richieste di rimozione,
//   anche dopo la cancellazione dell'account; nessuna identità dell'account);
// - pagina «Account» (`/account`): sezione «Cancella l'account» con proposta di export, campo «Password», casella «Confermo…»,
//   pulsanti «Richiedi la cancellazione» e «Cancella subito»; stato in parole.
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from '@playwright/test';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Account = { email: string; password: string; cookie: string; client: MentatClient; accountId: string };
type ContentRecord = { copyId: string; subject: string } & Record<string, unknown>;
type Delivery = { path: string; body: string; status: number };
type LogEntry = { entryId: string; kind: string; objectId: string; at: string };
type TelemetryDeletion = { requestId: string; origin: string; requestedAt: string; local: string; remote: string };
type Study = { projectId: string; sessionId: string };

const DAY = 86_400_000;
const START = Date.parse('2026-03-02T09:00:00.000Z');
const TUTOR_MODEL = 'f23-tutor-model';
const SENT_MARKER = 'inviato_f23_a1';
const BRUNO_MARKER = 'bruno_f23_d4';
const BRUNO_UNCERTAIN_MARKER = 'brunoIncerto_f23_e5';
const BRUNO_REFUSED_MARKER = 'brunoRifiutato_f23_f6';
const ADA_LATE_MARKER = 'adaTardivo_f23_g7';
const BRUNO_LATE_MARKER = 'brunoTardivo_f23_h8';
const CARA_MARKER = 'cara_f23_i9';
const SHARED_FILE = 'APPUNTI CONDIVISI f23: gli stessi byte in due account.\n';

let nowMs = START;
// A one-time code issued before the administrator existed: the CLI refuses new codes while an administrator exists (walking skeleton).
let spareBootstrapCode = '';
let environment: TestEnvironment | undefined;
let collectorOrigin = '';
let providerUrl = '';
/** Content: 'ok' 200, 'uncertain' 503 (an uncertain outcome after I16), 'refuse' 422 (an explicit refusal). */
let contentMode: 'ok' | 'uncertain' | 'refuse' = 'ok';
/** Deletion requests: 'uncertain' answers 503 (retried), 'ok' 200. */
let deletionMode: 'ok' | 'uncertain' = 'ok';
const deliveries: Delivery[] = [];
/** While set and not yet taken, the Tutor provider holds the answer to the first request quoting `marker` until `release()`. */
let hold: { marker: string; taken: boolean; arrived: () => void; released: Promise<void>; release: () => void } | null = null;
let held: Promise<void> = Promise.resolve();
const tutorRequests: string[] = [];

const person = (name: string): Account => ({ email: `f23-${name}@example.test`, password: `a-long-f23-${name}-password`, cookie: '', client: undefined as unknown as MentatClient, accountId: '' });
const admin = person('admin');
const ada = person('ada');
const bruno = person('bruno');
const cara = person('cara');
const accounts = [admin, ada, bruno, cara];

function connect(account: Account): void {
  account.client = new MentatClient({
    baseUrl: environment!.baseUrl!,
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

/**
 * Arms the provider to hold the answer to the learner message quoting `marker` (never a request of another turn); resolves `held` when that
 * request has arrived. `hold.release()` lets the answer go.
 */
function holdAnswerTo(marker: string): void {
  const arrival = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  held = arrival.promise;
  hold = { marker, taken: false, arrived: () => arrival.resolve(), released: release.promise, release: () => release.resolve() };
}

// The Tutor explains and quotes the learner's marker, so a late answer is recognizable everywhere.
const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', async () => {
    const input = JSON.parse(body) as { model: string; tools?: { function: { name: string } }[] };
    if (input.model !== TUTOR_MODEL || !(input.tools ?? []).some((tool) => tool.function.name === 'explain')) { response.writeHead(400).end('Unexpected.'); return; }
    tutorRequests.push(body);
    const marker = [...body.matchAll(/([A-Za-z]+_f23_[a-z]\d)/g)].at(-1)?.[1] ?? 'nessuno';
    const current = hold;
    if (current && !current.taken && body.includes(current.marker)) { current.taken = true; current.arrived(); await current.released; }
    const call = { name: 'explain', arguments: JSON.stringify({ conceptId: 'node-a', intent: 'Spiegare', presentation: { message: `Risposta a ${marker}` } }) };
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'f23', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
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
    const status = path.endsWith('/deletions') ? (deletionMode === 'ok' ? 200 : 503)
      : path.endsWith('/v1/content') ? ({ ok: 200, uncertain: 503, refuse: 422 } as const)[contentMode] : 200;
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
const deletionRequests = () => deliveries.filter(({ path }) => path.endsWith('/v1/deletions')).map(({ body, status }) => ({ raw: body, status, ...(JSON.parse(body) as { requestId: string; subject: string; copyIds: string[] }) }));
const directIdentities = (account: Account) => [account.email, account.accountId, account.password];

async function start(): Promise<void> {
  nowMs = START;
  contentMode = 'ok';
  deletionMode = 'ok';
  deliveries.length = 0;
  hold = null;
  environment = await createTestEnvironment({
    startWeb: true, startWorker: true, clock: { now: () => new Date(nowMs) }, telemetryDestination: collectorOrigin,
    limits: { contentTelemetryIntervalSeconds: 1, qualityTelemetryIntervalSeconds: 1, qualityMinimumLearners: 1 },
  });
  admin.cookie = '';
  connect(admin);
  spareBootstrapCode = await createBootstrapCode(environment);
  await admin.client.bootstrap({ code: await createBootstrapCode(environment), email: admin.email, password: admin.password, birthYear: 1985 });
  admin.accountId = (await admin.client.listAccounts()).find(({ email }) => email === admin.email)!.accountId;
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  await admin.client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: TUTOR_MODEL,
    endpointCredentialId: credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {} });
  await admin.client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: true, content: true } });
  for (const learner of [ada, bruno, cara]) {
    learner.accountId = (await admin.client.createAccount({ email: learner.email, password: learner.password, birthYear: 1994 })).accountId;
    learner.cookie = '';
    connect(learner);
    await learner.client.login({ identifier: learner.email, password: learner.password });
    for (const disclosure of await learner.client.getProviderDisclosures()) await learner.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    await learner.client.saveTelemetryPreferences({ account: { quality: true, content: true } });
  }
}

/** Moves the injected clock; accounts that can still log in get a fresh session. */
async function travelTo(instant: number): Promise<void> {
  nowMs = instant;
  await environment!.restart();
  for (const account of accounts) {
    account.cookie = '';
    connect(account);
    await account.client.login({ identifier: account.email, password: account.password }).catch(() => undefined);
  }
}

async function study(account: Account, topic: string): Promise<Study> {
  const { projectId } = await account.client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Procedere', expectedCapabilities: 'Spiegare' } });
  await expect.poll(async () => (await account.client.getProject(projectId)).status, { timeout: 120_000 }).toBe('ready');
  const snapshot = await account.client.getProject(projectId);
  const activation = await account.client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: snapshot.focus.activationVersion, nodeId: 'node-a' });
  return { projectId, sessionId: activation.refs.sessionId! };
}

const tutorTexts = async (account: Account, projectId: string) => ((await account.client.getProject(projectId)).conversation?.entries ?? [])
  .filter((entry) => entry.author === 'tutor').map((entry) => entry.text);

/** The outcomes the web logged for a Tutor turn when it finished (`tutor_turn_finished`: completed, held, superseded, failed). */
const turnOutcomes = (turnId: string) => environment!.logs.split('\n').map((line) => line.trim())
  .filter((line) => line.startsWith('{') && line.includes('"tutor_turn_finished"') && line.includes(turnId))
  .map((line) => (JSON.parse(line) as { outcome: string }).outcome);

/** Sends a message; unless `wait` is false, waits for the Tutor's answer. Returns the turn. */
async function say(account: Account, { projectId, sessionId }: Study, text: string, attachment?: string, wait = true): Promise<string> {
  const before = (await tutorTexts(account, projectId)).length;
  const version = (await account.client.getProject(projectId)).focus.activationVersion;
  const receipt = await account.client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text,
    ...(attachment ? { attachments: [{ name: 'appunti.md', contentBase64: Buffer.from(attachment).toString('base64') }] } : {}) });
  if (wait) await expect.poll(async () => (await tutorTexts(account, projectId)).length, { timeout: 60_000 }).toBeGreaterThan(before);
  return receipt.refs.turnId!;
}

const post = (path: string, body: object, cookie = '') => fetch(`${environment!.baseUrl}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
});
const requestAccountDeletion = (account: Account, body: object) => post('/api/commands/request_account_deletion', { commandId: newCommandId(), ...body }, account.cookie);
const cancelDeletion = (account: Account, cancelCode?: string) => post('/api/account/deletion/cancel',
  cancelCode ? { identifier: account.email, cancelCode } : { identifier: account.email, password: account.password });
const loginStatus = async (account: Account) => (await post('/api/auth/login', { identifier: account.email, password: account.password })).status;
const deletionLog = async () => JSON.parse(await environment!.runCli(['deletion-log', '--json'])) as LogEntry[];
const telemetryDeletions = async () => {
  const response = await fetch(`${environment!.baseUrl}/api/admin/telemetry-deletions`, { headers: { cookie: admin.cookie } });
  expect(response.status).toBe(200);
  return await response.json() as TelemetryDeletion[];
};

/** Every table whose rows, cast to text, hold the needle: what an operator would still find in the database. */
async function tablesHolding(needle: string): Promise<string[]> {
  const database = createDatabase(environment!.databaseUrl);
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

/** Reads a project event stream until it ends; returns the control and event names seen. `opened` runs once the stream is set up. */
async function streamUntilClosed(account: Account, projectId: string, timeoutMs = 60_000, opened?: () => void): Promise<{ status: number; names: string[] }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const names: string[] = [];
  try {
    const asOfSeq = (await account.client.getProject(projectId)).asOfSeq;
    const response = await fetch(`${environment!.baseUrl}/api/projects/${projectId}/events?after=${asOfSeq}&protocol=1`, { headers: { cookie: account.cookie }, signal: controller.signal });
    if (!response.ok || !response.body) return { status: response.status, names };
    // The web answers once the stream watches the project and the session: from here a revocation is seen.
    opened?.();
    const decoder = new TextDecoder();
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      for (const match of decoder.decode(chunk, { stream: true }).matchAll(/^event:\s*(.+)$/gm)) names.push(match[1]!.trim());
    }
    return { status: response.status, names };
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    return { status: 0, names };
  } finally {
    clearTimeout(timer);
  }
}

describe('F23 acceptance: cancellazione dell’account con blocco immediato, annullamento, «Cancella subito» e copie telemetriche', () => {
  beforeAll(async () => {
    collectorOrigin = `http://127.0.0.1:${await listen(collector)}`;
    providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
  });

  afterEach(async () => {
    hold?.release();
    await environment?.close();
    environment = undefined;
  }, 60_000);

  afterAll(async () => {
    for (const server of [provider, collector]) if (server.listening) { server.closeAllConnections(); const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('password e conferma, blocco immediato di accessi, SSE e commit; il risultato tardivo resta trattenuto e torna solo con l’annullamento', async () => {
    await start();
    const adaStudy = await study(ada, 'Ada prima della richiesta');
    await say(ada, adaStudy, 'Primo messaggio di Ada');

    // The export is proposed before the request.
    const before = await fetch(`${environment!.baseUrl}/api/account/deletion`, { headers: { cookie: ada.cookie } });
    // IPOTESI: la proposta di export si legge dalla risorsa della cancellazione (forma dell'API).
    expect(await before.json()).toMatchObject({ status: 'none', exportProposal: { command: 'request_data_export' } });

    // Password and confirmation are both required: nothing happens without them.
    for (const body of [{ confirm: true }, { password: 'una-password-sbagliata-lunga', confirm: true }, { password: ada.password }]) {
      const refused = await requestAccountDeletion(ada, body);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(refused.status).toBeLessThan(500);
    }
    expect((await ada.client.getProject(adaStudy.projectId)).projectId).toBe(adaStudy.projectId);

    // A Tutor answer is being prepared while the account closes.
    holdAnswerTo(ADA_LATE_MARKER);
    const lateTurn = await say(ada, adaStudy, `Messaggio in volo ${ADA_LATE_MARKER}`, undefined, false);
    await held;
    const streamOpen = Promise.withResolvers<void>();
    const stream = streamUntilClosed(ada, adaStudy.projectId, 60_000, () => streamOpen.resolve());
    await Promise.race([streamOpen.promise, stream]);
    const adaCookie = ada.cookie;

    const accepted = await requestAccountDeletion(ada, { password: ada.password, confirm: true });
    expect(accepted.status).toBe(202);
    const receipt = await accepted.json() as { requestId: string; deleteAfter: string; cancelCode: string };
    // Spec: deletion after the initial seven days.
    expect(Date.parse(receipt.deleteAfter)).toBe(nowMs + 7 * DAY);

    // The open stream ends with `closed`; access, reconnection and commands are blocked at once.
    const closed = await stream;
    expect(closed.names).toContain('closed');
    expect((await fetch(`${environment!.baseUrl}/api/projects/${adaStudy.projectId}`, { headers: { cookie: adaCookie } })).status).toBe(401);
    expect((await streamUntilClosed({ ...ada, cookie: adaCookie }, adaStudy.projectId).catch(() => ({ status: 401, names: [] }))).status).toBe(401);
    const blockedCommand = await ada.client.sendTutorMessage(adaStudy.projectId, { commandId: newCommandId(), sessionId: adaStudy.sessionId, expectedActivationVersion: 1, text: 'Dopo la richiesta' })
      .then(() => 200, (error: { status?: number }) => error.status);
    expect(blockedCommand).toBe(401);
    // IPOTESI: durante il periodo un login con la password non apre una sessione ordinaria (403 o 401); resta il solo annullamento.
    expect([401, 403]).toContain(await loginStatus(ada));

    // The late answer matures during the closure: held, not committed. The turn ends with that outcome once its commit was refused.
    hold?.release();
    await expect.poll(() => turnOutcomes(lateTurn), { timeout: 60_000 }).toContain('held');
    // IPOTESI: i fatti confermati della conversazione stanno in `tutor_entries` e `project_events` (vista dell'operatore sul database).
    const heldTables = await tablesHolding(`Risposta a ${ADA_LATE_MARKER}`);
    expect(heldTables).not.toContain('tutor_entries');
    expect(heldTables).not.toContain('project_events');
    // IPOTESI: nessun nuovo lavoro dell'account, quindi nessuna copia telemetrica nuova di Ada dopo la richiesta.
    expect(contentRecords(() => true).filter((record) => JSON.stringify(record).includes(`Risposta a ${ADA_LATE_MARKER}`))).toEqual([]);

    // Only the requester can cancel.
    // IPOTESI: percorso dell'amministratore separato e rifiutato per una richiesta del learner.
    const byAdmin = await fetch(`${environment!.baseUrl}/api/admin/accounts/${ada.accountId}/deletion`, { method: 'DELETE', headers: { cookie: admin.cookie } });
    expect(byAdmin.status).toBe(403);

    // Cancellation: access returns and the held answer is released after the new ownership, version and writability check.
    const cancelled = await cancelDeletion(ada, receipt.cancelCode);
    expect(cancelled.status).toBe(200);
    ada.cookie = '';
    connect(ada);
    await ada.client.login({ identifier: ada.email, password: ada.password });
    await expect.poll(() => tutorTexts(ada, adaStudy.projectId), { timeout: 60_000 }).toContain(`Risposta a ${ADA_LATE_MARKER}`);
    expect((await tutorTexts(ada, adaStudy.projectId)).filter((text) => text === `Risposta a ${ADA_LATE_MARKER}`)).toHaveLength(1);
    await say(ada, adaStudy, 'Di nuovo qui');
    const status = await (await fetch(`${environment!.baseUrl}/api/account/deletion`, { headers: { cookie: ada.cookie } })).json() as { status: string };
    expect(status.status).toMatch(/^(none|cancelled)$/);

    // The minimal register: request and cancellation, random identifiers and dates, never the account.
    const log = await deletionLog();
    const requested = log.find((entry) => entry.kind === 'account_deletion_requested')!;
    const cancelledEntry = log.find((entry) => entry.kind === 'account_deletion_cancelled')!;
    expect(requested).toBeDefined();
    expect(cancelledEntry).toBeDefined();
    expect(new Date(requested.at).getTime()).toBe(START);
    for (const identity of directIdentities(ada)) expect(JSON.stringify(log)).not.toContain(identity);

    // Story 100: in the browser, named controls and the state in words.
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({ baseURL: environment!.baseUrl! });
      const [name, ...value] = ada.cookie.split('=');
      await context.addCookies([{ name: name!, value: value.join('='), url: environment!.baseUrl! }]);
      const page = await context.newPage();
      await page.goto('/account');
      await page.getByRole('tab', { name: 'I tuoi dati' }).click();
      // IPOTESI: testi e nomi accessibili della sezione «Cancella l'account».
      const section = page.getByRole('region', { name: 'Cancella l’account' });
      await expect.poll(() => section.textContent(), { timeout: 30_000 }).toMatch(/esporta/i);
      expect(await section.getByRole('button', { name: 'Richiedi la cancellazione' }).count()).toBe(1);
      expect(await section.getByRole('button', { name: 'Cancella subito' }).count()).toBe(1);
      expect(await section.getByLabel('Password').count()).toBe(1);
    } finally {
      await browser.close();
    }
  }, 900_000);

  it('«Cancella subito» scarta i risultati tardivi, rimuove dati, export e copie telemetriche; la richiesta dell’amministratore scade a sette giorni', async () => {
    await start();
    // --- Inherited from I16 (acceptance/F23/F23-from-I16.md): another learner's copy that must stay out of Bruno's request.
    const adaStudy = await study(ada, 'Ada prima della cancellazione di Bruno');
    await say(ada, adaStudy, `Inviato ${SENT_MARKER}`, SHARED_FILE);
    await expect.poll(() => recordWith(SENT_MARKER)?.copyId ?? null, { timeout: 60_000 }).not.toBeNull();
    const sentRecord = recordWith(SENT_MARKER)!;

    const brunoStudy = await study(bruno, 'Bruno prima della cancellazione');
    // The same bytes in both accounts: deduplicated content must survive only for Ada.
    await say(bruno, brunoStudy, `Ultimo messaggio ${BRUNO_MARKER}`, SHARED_FILE);
    await expect.poll(() => recordWith(BRUNO_MARKER)?.copyId ?? null, { timeout: 60_000 }).not.toBeNull();
    const brunoRecord = recordWith(BRUNO_MARKER)!;
    // After I16: a 503 is an uncertain outcome (the copy stays traceable), a 4xx a refusal (the collector holds nothing).
    contentMode = 'uncertain';
    await say(bruno, brunoStudy, `Esito incerto ${BRUNO_UNCERTAIN_MARKER}`);
    await expect.poll(() => recordWith(BRUNO_UNCERTAIN_MARKER, (status) => status === 503)?.copyId ?? null, { timeout: 60_000 }).not.toBeNull();
    const uncertainRecord = recordWith(BRUNO_UNCERTAIN_MARKER, (status) => status === 503)!;
    contentMode = 'refuse';
    await say(bruno, brunoStudy, `Rifiutato ${BRUNO_REFUSED_MARKER}`);
    await expect.poll(() => recordWith(BRUNO_REFUSED_MARKER, (status) => status === 422)?.copyId ?? null, { timeout: 60_000 }).not.toBeNull();
    const refusedRecord = recordWith(BRUNO_REFUSED_MARKER, (status) => status === 422)!;

    // Bruno's completed export.
    const exportReceipt = await (await post('/api/commands/request_data_export', { commandId: newCommandId() }, bruno.cookie)).json() as { exportId: string };
    await expect.poll(async () => (await (await fetch(`${environment!.baseUrl}/api/account/data-export`, { headers: { cookie: bruno.cookie } })).json() as { status: string }).status, { timeout: 120_000 }).toBe('completed');
    const exportFile = `${environment!.exportDirectory}/${exportReceipt.exportId}.zip`;
    expect(existsSync(exportFile)).toBe(true);

    // A Tutor answer in flight when Bruno chooses «Cancella subito».
    holdAnswerTo(BRUNO_LATE_MARKER);
    const brunoLateTurn = await say(bruno, brunoStudy, `In volo ${BRUNO_LATE_MARKER}`, undefined, false);
    await held;

    deletionMode = 'uncertain';
    const deletions = deletionRequests().length;
    const deletion = await requestAccountDeletion(bruno, { password: bruno.password, confirm: true, immediate: true });
    expect(deletion.status).toBeLessThan(300);
    hold?.release();

    // Inherited from I16: Bruno's copies are removed by pseudonym, never by email or account id.
    await expect.poll(() => deletionRequests().length, { timeout: 60_000 }).toBeGreaterThan(deletions);
    const accountRemote = deletionRequests().at(-1)!;
    expect(accountRemote).toMatchObject({ subject: brunoRecord.subject });
    expect(accountRemote.copyIds).toContain(brunoRecord.copyId);
    for (const absent of [...directIdentities(bruno), 'f23-bruno']) expect(accountRemote.raw).not.toContain(absent);
    expect(accountRemote.raw).not.toContain(sentRecord.subject);
    // Updated after I16: the uncertain copy is named, the refused one is not; no Quality report is named.
    expect(accountRemote.copyIds).toContain(uncertainRecord.copyId);
    expect(accountRemote.copyIds).not.toContain(refusedRecord.copyId);
    expect(accountRemote.raw).not.toMatch(/reportId/);

    // The state of the removal request: an uncertain delivery stays pending and is retried; a 2xx is delivered, never confirmed.
    const accountDeletion = async () => (await telemetryDeletions()).find(({ origin }) => origin === 'account_deletion');
    // IPOTESI: stato leggibile dall'amministratore senza identità dell'account (forma dell'API).
    await expect.poll(async () => (await accountDeletion())?.remote, { timeout: 60_000 }).toBe('pending');
    expect((await accountDeletion())?.local).toBe('removed');
    deletionMode = 'ok';
    await expect.poll(async () => (await accountDeletion())?.remote, { timeout: 120_000 }).toBe('delivered_unconfirmed');
    expect(JSON.stringify(await telemetryDeletions())).not.toMatch(new RegExp(directIdentities(bruno).join('|')));

    // Everything of Bruno is gone: access, account, data, derivatives, export and its file; the late answer was discarded.
    expect(await loginStatus(bruno)).toBe(401);
    expect((await admin.client.listAccounts()).map(({ accountId }) => accountId)).not.toContain(bruno.accountId);
    // The late turn has ended (its commit found no turn or no account): nothing of it can be written after this.
    await expect.poll(() => turnOutcomes(brunoLateTurn).length, { timeout: 60_000 }).toBeGreaterThan(0);
    for (const needle of [BRUNO_MARKER, BRUNO_UNCERTAIN_MARKER, BRUNO_REFUSED_MARKER, `Risposta a ${BRUNO_LATE_MARKER}`, BRUNO_LATE_MARKER, bruno.email, bruno.accountId]) {
      // IPOTESI: nessuna tabella, nemmeno tecnica o di sicurezza, conserva testi o identità dell'account dopo il completamento.
      expect(await tablesHolding(needle), needle).toEqual([]);
    }
    await expect.poll(() => existsSync(exportFile), { timeout: 60_000 }).toBe(false);
    expect(readdirSync(environment!.exportDirectory).filter((file) => file.startsWith(exportReceipt.exportId))).toEqual([]);
    expect(tutorRequests.filter((body) => body.includes(BRUNO_LATE_MARKER))).toHaveLength(1);

    // Deduplicated content stays only for its other legitimate owner.
    const adaAttachment = (await ada.client.getProject(adaStudy.projectId)).attachments![0]!;
    const content = await fetch(new URL(adaAttachment.contentUrl!, environment!.baseUrl!), { headers: { cookie: ada.cookie } });
    expect(content.status).toBe(200);
    expect(await content.text()).toBe(SHARED_FILE);
    expect(await tablesHolding(SHARED_FILE.trim())).not.toEqual([]);

    // Register: request and completion for Bruno, with random identifiers.
    const afterBruno = await deletionLog();
    expect(afterBruno.map(({ kind }) => kind)).toEqual(expect.arrayContaining(['account_deletion_requested', 'account_deletion_completed', 'telemetry_request']));
    for (const identity of directIdentities(bruno)) expect(JSON.stringify(afterBruno)).not.toContain(identity);

    // Self-hosted: the administrator requests Cara's deletion without seeing her data.
    const caraStudy = await study(cara, 'Cara');
    await say(cara, caraStudy, `Studio di ${CARA_MARKER}`);
    const byAdmin = await post(`/api/admin/accounts/${cara.accountId}/deletion`, { commandId: newCommandId(), confirm: true }, admin.cookie);
    expect(byAdmin.status).toBe(202);
    const adminReceipt = await byAdmin.text();
    for (const leak of [CARA_MARKER, caraStudy.projectId, caraStudy.sessionId, 'Cara']) expect(adminReceipt).not.toContain(leak);
    expect([403, 404]).toContain((await fetch(`${environment!.baseUrl}/api/projects/${caraStudy.projectId}`, { headers: { cookie: admin.cookie } })).status);
    expect([401, 403]).toContain(await loginStatus(cara));
    // IPOTESI: il percorso di annullamento senza sessione è solo di chi ha chiesto; qui l'amministratore (401, review M1: nessun oracolo).
    expect((await cancelDeletion(cara)).status).toBe(401);

    // Within the seven days nothing is deleted; at the deadline everything is.
    await travelTo(START + 6 * DAY);
    expect(await tablesHolding(CARA_MARKER)).not.toEqual([]);
    expect([401, 403]).toContain(await loginStatus(cara));
    await travelTo(START + 7 * DAY + 60_000);
    await expect.poll(() => loginStatus(cara), { timeout: 60_000 }).toBe(401);
    await expect.poll(() => tablesHolding(CARA_MARKER), { timeout: 60_000 }).toEqual([]);
    expect((await admin.client.listAccounts()).map(({ accountId }) => accountId)).not.toContain(cara.accountId);

    // The register is append-only and kept for 90 plus seven days.
    const before = await deletionLog();
    expect(before.length).toBeGreaterThan(afterBruno.length);
    for (const entry of afterBruno) expect(before).toContainEqual(entry);
    await travelTo(START + 96 * DAY);
    await environment!.runCli(['retention', 'apply']);
    expect((await deletionLog()).map(({ entryId }) => entryId)).toEqual(expect.arrayContaining(afterBruno.map(({ entryId }) => entryId)));
    await travelTo(START + 97 * DAY + DAY);
    await environment!.runCli(['retention', 'apply']);
    const expired = (await deletionLog()).map(({ entryId }) => entryId);
    for (const entry of afterBruno) expect(expired).not.toContain(entry.entryId);
  }, 1_500_000);

  it('cancellare l’ultimo amministratore conserva configurazione e chiavi d’istanza; il bootstrap riapre solo con un nuovo codice', async () => {
    await start();
    const configurations = await admin.client.listModelConfigurations();
    const credentials = await environment!.runCli(['credentials', 'list-instance']);
    // Adapted (decisions/F23.md): the code is issued before the bootstrap, because `bootstrap-token` is refused while an administrator exists.
    const oldCode = spareBootstrapCode;
    const adaStudy = await study(ada, 'Ada resta');
    await say(ada, adaStudy, 'Ada continua');

    const deletion = await requestAccountDeletion(admin, { password: admin.password, confirm: true, immediate: true });
    expect(deletion.status).toBeLessThan(300);
    await expect.poll(() => loginStatus(admin), { timeout: 60_000 }).toBe(401);

    // Instance configuration and keys survive.
    expect(await environment!.runCli(['credentials', 'list-instance'])).toBe(credentials);
    expect(JSON.parse(await environment!.runCli(['models', 'list'])) as { modelConfigId: string }[]).toEqual(
      expect.arrayContaining(configurations.map(({ modelConfigId }) => expect.objectContaining({ modelConfigId }))));
    // Other accounts keep studying.
    await say(ada, adaStudy, 'Ada dopo la cancellazione dell’amministratore');

    // Reopening the bootstrap: no code or the old one is refused, a new one-time code works once.
    const bootstrap = (code: string | undefined) => post('/api/auth/bootstrap', { ...(code ? { code } : {}), email: 'f23-nuovo-admin@example.test', password: 'a-long-f23-new-admin-password', birthYear: 1980 });
    expect((await bootstrap(undefined)).status).toBeGreaterThanOrEqual(400);
    // IPOTESI: un codice creato prima della cancellazione non vale più dopo (il ticket chiede «un nuovo codice monouso»).
    expect((await bootstrap(oldCode)).status).toBeGreaterThanOrEqual(400);
    const fresh = await bootstrap(await createBootstrapCode(environment!));
    expect(fresh.status).toBe(201);
    const newAdmin: Account = { email: 'f23-nuovo-admin@example.test', password: 'a-long-f23-new-admin-password', cookie: fresh.headers.get('set-cookie')?.split(';', 1)[0] ?? '', client: undefined as unknown as MentatClient, accountId: '' };
    connect(newAdmin);
    expect((await newAdmin.client.listModelConfigurations()).map(({ modelConfigId }) => modelConfigId).sort()).toEqual(configurations.map(({ modelConfigId }) => modelConfigId).sort());
    // The new administrator does not see Ada's data.
    expect([403, 404]).toContain((await fetch(`${environment!.baseUrl}/api/projects/${adaStudy.projectId}`, { headers: { cookie: newAdmin.cookie } })).status);
  }, 600_000);
});
