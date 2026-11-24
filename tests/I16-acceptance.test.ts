// File: tests/I16-acceptance.test.ts
// Acceptance test scritto PRIMA dell'implementazione di I16, solo dal ticket e dalle spec; l'implementer può adattarlo annotando le
// modifiche in decisions/I16.md, senza indebolirlo.
//
// Reali (integration/mvp): web, worker e Postgres; lavori periodici Contenuti (I13, `POST <origine>/v1/content`, record con `copyId`,
// `subject` pseudonimo, `collectedAt`, `expiresAt`) e Qualità (I14, `POST <origine>/v1/quality`, report con `reportId`); consenso
// d'istanza e dell'account; `mentat erase --session|--project`; orologio iniettato spostato da `environment.restart()`.
// API ipotizzate (adattare senza indebolire i comportamenti verificati):
// - GET /api/telemetry/sent → { subject, sent: SentEntry[], notSent: NotSentEntry[], deletionRequests: DeletionRequest[], cursor }
//   SentEntry { level: 'content' | 'quality', copyId | reportId, destination, period: { from, to }, collectedAt, sentAt, expiresAt,
//               status: 'sent' | 'deletion_requested' }
//   NotSentEntry { level, copyId, collectedAt, expiresAt, status: 'prepared' | 'never_sent' } (preparati e mai partiti; i ritirati
//               per revoca restano `never_sent`; nessun testo della copia);
//   DeletionRequest { requestId, commandId | null, origin: 'learner' | 'targeted_erasure' | 'account_deletion', requestedAt,
//               copyIds, reportIds, local: 'pending' | 'removed', remote: 'pending' | 'delivered_unconfirmed' | 'undeliverable' }
//   (`remote` non vale mai 'confirmed': senza servizio, protocollo e credenziali reali una cancellazione remota non è verificabile);
// - POST /api/commands/request_telemetry_deletion { commandId } → 202 { status: 'accepted', requestId, cursor }; stesso commandId →
//   stessa ricevuta, una sola riga nel registro delle cancellazioni di Fondamenta (`deletion_events`, `object_type =
//   'telemetry_request'`, `object_id = requestId`);
// - GET /api/telemetry/sent/events (SSE, `Last-Event-ID` = cursore): `telemetry_deletion_updated` { requestId, local, remote };
// - richiesta di cancellazione al collettore: `POST <origine>/v1/deletions` { requestId, subject, copyIds, reportIds }, solo
//   identificativi pseudonimi; una risposta 2xx dà `delivered_unconfirmed`, mai una conferma;
// - pagina «Dati inviati» su `/telemetry/sent`, sezioni intitolate «Inviati» e «Preparati o mai inviati»;
// - Fondamenta, solo nel terzo test: F22 (`request_data_export`, ZIP), F23 (`request_account_deletion` con «Cancella subito»),
//   F24 (`mentat dump --output`, `mentat restore --input`). I16 li precede nell'ordine dei ticket: vedi le assunzioni.
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { inflateRawSync } from 'node:zlib';
import { chromium } from '@playwright/test';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Account = { email: string; password: string; cookie: string; client: MentatClient; accountId: string };
type ContentRecord = { copyId: string; subject: string; category: string; collectedAt: string; expiresAt: string } & Record<string, unknown>;
type SentEntry = { level: 'content' | 'quality'; copyId?: string; reportId?: string; destination: string; period: { from: string; to: string }; collectedAt: string; sentAt: string; expiresAt: string; status: string };
type NotSentEntry = { level: 'content' | 'quality'; copyId: string; collectedAt: string; expiresAt: string; status: 'prepared' | 'never_sent' };
type DeletionRequest = { requestId: string; commandId: string | null; origin: string; requestedAt: string; copyIds: string[]; reportIds: string[]; local: string; remote: string };
type SentView = { subject: string; sent: SentEntry[]; notSent: NotSentEntry[]; deletionRequests: DeletionRequest[]; cursor: string };
type Delivery = { path: string; body: string; status: number };

const DAY = 86_400_000;
const START = Date.parse('2026-03-02T09:00:00.000Z');
const TUTOR_MODEL = 'i16-tutor-model';
const QUIET_MS = 4_000;
const SENT_MARKER = 'inviato_i16_a1';
const REFUSED_MARKER = 'rifiutato_i16_b2';
const REVOKED_MARKER = 'dopoRevoca_i16_c3';
const BRUNO_MARKER = 'bruno_i16_d4';
const BRUNO_LATER_MARKER = 'brunoDopo_i16_e5';
const ERASED_SESSION_MARKER = 'sessioneCancellata_i16_f6';
const KEPT_SESSION_MARKER = 'sessioneRestante_i16_a7';
const LATE_MARKER = 'tardivo_i16_b8';
const DUMPED_MARKER = 'nelDump_i16_c9';

let nowMs = START;
let environment: TestEnvironment | undefined;
let collectorOrigin = '';
let providerUrl = '';
/** 'ok' answers 200; 'refuse' answers 503 to content and quality (deletions are always accepted). */
let collectorMode: 'ok' | 'refuse' = 'ok';
const deliveries: Delivery[] = [];
const admin: Account = { email: 'i16-admin@example.test', password: 'a-long-i16-admin-password', cookie: '', client: undefined as unknown as MentatClient, accountId: '' };
const ada: Account = { email: 'i16-ada@example.test', password: 'a-long-i16-ada-password', cookie: '', client: undefined as unknown as MentatClient, accountId: '' };
const bruno: Account = { email: 'i16-bruno@example.test', password: 'a-long-i16-bruno-password', cookie: '', client: undefined as unknown as MentatClient, accountId: '' };
const accounts = [admin, ada, bruno];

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

// The Tutor explains: its entries can be rephrased («Riformula», a Quality fact) and the learner's messages are Content sources.
const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { model: string; tools?: { function: { name: string } }[] };
    if (input.model !== TUTOR_MODEL || !(input.tools ?? []).some((tool) => tool.function.name === 'explain')) {
      response.writeHead(400).end('Unexpected model or tool set.');
      return;
    }
    const call = { name: 'explain', arguments: JSON.stringify({ conceptId: 'node-a', intent: 'Spiegare il procedimento', presentation: { message: 'Ecco come si procede.' } }) };
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'i16', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } : {}) })}\n\n`;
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
    const status = path.endsWith('/deletions') || collectorMode === 'ok' ? 200 : 503;
    deliveries.push({ path, body, status });
    response.writeHead(status, { 'content-type': 'application/json' }).end('{}');
  });
});

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

/** Content records the collector accepted (2xx): the only ones actually sent. */
function acceptedContent(): ContentRecord[] {
  return deliveries.filter(({ path, status }) => path.endsWith('/v1/content') && status < 300)
    .flatMap(({ body }) => (JSON.parse(body) as { records: ContentRecord[] }).records);
}
const acceptedQuality = () => deliveries.filter(({ path, status }) => path.endsWith('/v1/quality') && status < 300).map(({ body }) => JSON.parse(body) as { reportId: string; collectedAt: string; expiresAt: string });
const deletionRequests = () => deliveries.filter(({ path }) => path.endsWith('/v1/deletions')).map(({ body }) => ({ raw: body, ...(JSON.parse(body) as { requestId: string; subject: string; copyIds: string[]; reportIds: string[] }) }));
const recordWith = (marker: string) => acceptedContent().find((record) => JSON.stringify(record).includes(marker));

async function start(): Promise<void> {
  nowMs = START;
  collectorMode = 'ok';
  deliveries.length = 0;
  environment = await createTestEnvironment({
    startWeb: true, startWorker: true, clock: { now: () => new Date(nowMs) }, telemetryDestination: collectorOrigin,
    limits: { contentTelemetryIntervalSeconds: 1, qualityTelemetryIntervalSeconds: 1, qualityMinimumLearners: 1 },
  });
  connect(admin);
  await admin.client.bootstrap({ code: await createBootstrapCode(environment), email: admin.email, password: admin.password, birthYear: 1985 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  await admin.client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: TUTOR_MODEL,
    endpointCredentialId: credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {} });
  // The administrator authorizes both levels for the instance, not for their own account.
  await admin.client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: true, content: true } });
  for (const learner of [ada, bruno]) {
    learner.accountId = (await admin.client.createAccount({ email: learner.email, password: learner.password, birthYear: 1994 })).accountId;
    learner.cookie = '';
    connect(learner);
    await learner.client.login({ identifier: learner.email, password: learner.password });
    for (const disclosure of await learner.client.getProviderDisclosures()) await learner.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    await learner.client.saveTelemetryPreferences({ account: { quality: true, content: true } });
  }
}

async function travelTo(instant: number): Promise<void> {
  nowMs = instant;
  await environment!.restart();
  for (const account of accounts) {
    account.cookie = '';
    connect(account);
    await account.client.login({ identifier: account.email, password: account.password });
  }
}

async function study(account: Account, topic: string): Promise<{ projectId: string; sessionId: string }> {
  const { projectId } = await account.client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Procedere', expectedCapabilities: 'Spiegare' } });
  await expect.poll(async () => (await account.client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  const snapshot = await account.client.getProject(projectId);
  const activation = await account.client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: snapshot.focus.activationVersion, nodeId: 'node-a' });
  return { projectId, sessionId: activation.refs.sessionId! };
}

async function say(account: Account, { projectId, sessionId }: { projectId: string; sessionId: string }, text: string): Promise<string> {
  const tutorEntries = async () => (await account.client.getProject(projectId)).conversation?.entries.filter((entry) => entry.author === 'tutor') ?? [];
  const before = (await tutorEntries()).length;
  const version = (await account.client.getProject(projectId)).focus.activationVersion;
  await account.client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text });
  await expect.poll(async () => (await tutorEntries()).length, { timeout: 30_000 }).toBeGreaterThan(before);
  return (await tutorEntries()).at(-1)!.entryId;
}

async function sentView(account: Account): Promise<SentView> {
  const response = await fetch(`${environment!.baseUrl}/api/telemetry/sent`, { headers: { cookie: account.cookie } });
  expect(response.status).toBe(200);
  return await response.json() as SentView;
}

function requestDeletion(account: Account, commandId: string): Promise<Response> {
  return fetch(`${environment!.baseUrl}/api/commands/request_telemetry_deletion`, {
    method: 'POST', headers: { cookie: account.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ commandId }),
  });
}

async function readEvents(account: Account, lastEventId: string, done: (events: { type: string; data: Record<string, unknown> }[]) => boolean, timeoutMs = 60_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const events: { type: string; data: Record<string, unknown> }[] = [];
  try {
    const response = await fetch(`${environment!.baseUrl}/api/telemetry/sent/events`, { headers: { accept: 'text/event-stream', cookie: account.cookie, 'last-event-id': lastEventId }, signal: controller.signal });
    expect(response.status).toBe(200);
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let boundary = buffer.indexOf('\n\n'); boundary >= 0; boundary = buffer.indexOf('\n\n')) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const type = /^event:\s*(.+)$/m.exec(block)?.[1]?.trim() ?? 'message';
        const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('');
        if (!data) continue;
        events.push({ type, data: JSON.parse(data) as Record<string, unknown> });
        if (done(events)) return events;
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return events;
}

/** Text of every entry of a ZIP (store or deflate, no ZIP64): enough to read the account export without Mentat. */
function zipText(archive: Buffer): string {
  let end = archive.length - 22;
  while (end >= 0 && archive.readUInt32LE(end) !== 0x06054b50) end -= 1;
  const texts: string[] = [];
  let offset = archive.readUInt32LE(end + 16);
  for (let index = 0; index < archive.readUInt16LE(end + 10); index += 1) {
    const method = archive.readUInt16LE(offset + 10);
    const size = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const local = archive.readUInt32LE(offset + 42);
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = archive.subarray(start, start + size);
    texts.push((method === 8 ? inflateRawSync(data) : data).toString('utf8'));
    offset += 46 + nameLength + archive.readUInt16LE(offset + 30) + archive.readUInt16LE(offset + 32);
  }
  return texts.join('\n');
}

const directIdentities = (account: Account) => [account.email, account.accountId, account.password];

describe('I16 acceptance: «Dati inviati», revoca e cancellazione delle copie telemetriche senza fingere la cancellazione remota', () => {
  beforeAll(async () => {
    providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
    collectorOrigin = `http://127.0.0.1:${await listen(collector)}`;
  });

  afterEach(async () => {
    await environment?.close();
    environment = undefined;
  }, 60_000);

  afterAll(async () => {
    for (const server of [provider, collector]) {
      if (!server.listening) continue;
      const closed = once(server, 'close');
      server.closeAllConnections();
      server.close();
      await closed;
    }
  }, 60_000);

  it('distingue inviati da preparati, la revoca ferma i nuovi invii e la richiesta di cancellazione è registrata una volta e resta non confermata', async () => {
    await start();
    const adaStudy = await study(ada, 'Repliche di Ada');
    const brunoStudy = await study(bruno, 'Repliche di Bruno');

    // Sent: a Content copy and a Quality report with Ada's «Riformula».
    const entryId = await say(ada, adaStudy, `Procedo così ${SENT_MARKER}`);
    await ada.client.rephraseTutorEntry(adaStudy.projectId, { commandId: newCommandId(), sessionId: adaStudy.sessionId, expectedActivationVersion: (await ada.client.getProject(adaStudy.projectId)).focus.activationVersion, entryId, choice: 'example' });
    await say(bruno, brunoStudy, `Procedo anch'io ${BRUNO_MARKER}`);
    await expect.poll(() => recordWith(SENT_MARKER)?.copyId ?? null, { timeout: 30_000 }).not.toBeNull();
    await expect.poll(() => recordWith(BRUNO_MARKER)?.copyId ?? null, { timeout: 30_000 }).not.toBeNull();
    await expect.poll(() => acceptedQuality().length, { timeout: 30_000 }).toBeGreaterThan(0);
    const sentRecord = recordWith(SENT_MARKER)!;
    const brunoRecord = recordWith(BRUNO_MARKER)!;
    const report = acceptedQuality()[0]!;

    // Prepared but refused by the collector: never claimed as sent.
    collectorMode = 'refuse';
    await say(ada, adaStudy, `Questo non parte ${REFUSED_MARKER}`);
    await expect.poll(() => deliveries.some(({ body, status }) => status === 503 && body.includes(REFUSED_MARKER)), { timeout: 30_000 }).toBe(true);

    const view = await sentView(ada);
    expect(view.subject).toBe(sentRecord.subject);
    const sentCopy = view.sent.find(({ copyId }) => copyId === sentRecord.copyId);
    expect(sentCopy).toMatchObject({ level: 'content', destination: collectorOrigin, status: 'sent', collectedAt: sentRecord.collectedAt, expiresAt: sentRecord.expiresAt });
    expect(Date.parse(sentCopy!.expiresAt) - Date.parse(sentCopy!.collectedAt)).toBe(90 * DAY);
    expect(Date.parse(sentCopy!.period.from)).toBeLessThanOrEqual(Date.parse(sentCopy!.collectedAt));
    expect(view.sent.find(({ reportId }) => reportId === report.reportId)).toMatchObject({ level: 'quality', destination: collectorOrigin, status: 'sent', expiresAt: report.expiresAt });
    expect(view.notSent).toHaveLength(1);
    expect(view.notSent[0]).toMatchObject({ level: 'content', status: 'prepared' });
    expect(view.sent.map(({ copyId }) => copyId)).not.toContain(view.notSent[0]!.copyId);
    // Only Ada's own copies, with no text and no direct identity.
    const viewText = JSON.stringify(view);
    for (const absent of [brunoRecord.copyId, brunoRecord.subject, SENT_MARKER, REFUSED_MARKER, ...directIdentities(ada)]) expect(viewText).not.toContain(absent);
    expect(JSON.stringify(await sentView(bruno))).not.toContain(sentRecord.copyId);

    // The personal page says it in words.
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({ baseURL: environment!.baseUrl! });
      await context.addCookies([{ name: ada.cookie.split('=')[0]!, value: ada.cookie.slice(ada.cookie.indexOf('=') + 1), url: environment!.baseUrl! }]);
      const page = await context.newPage();
      await page.goto('/telemetry/sent');
      const sentSection = page.getByRole('region', { name: 'Inviati' });
      const notSentSection = page.getByRole('region', { name: 'Preparati o mai inviati' });
      await expect.poll(() => sentSection.textContent(), { timeout: 30_000 }).toContain(sentRecord.copyId);
      expect(await sentSection.textContent()).toMatch(/Contenuti[\s\S]*Qualità|Qualità[\s\S]*Contenuti/);
      expect(await sentSection.textContent()).toContain(collectorOrigin);
      expect(await sentSection.textContent()).toMatch(/scade/i);
      expect(await notSentSection.textContent()).toContain(view.notSent[0]!.copyId);
      expect(await notSentSection.textContent()).not.toContain(sentRecord.copyId);
    } finally {
      await browser.close();
    }

    // Revocation: from the next periodic run nothing of Ada leaves, not even the copy already prepared; Bruno's still does.
    await ada.client.saveTelemetryPreferences({ account: { quality: false, content: false } });
    collectorMode = 'ok';
    await say(ada, adaStudy, `Dopo la revoca ${REVOKED_MARKER}`);
    await say(bruno, brunoStudy, `Continuo ${BRUNO_LATER_MARKER}`);
    await expect.poll(() => recordWith(BRUNO_LATER_MARKER)?.copyId ?? null, { timeout: 30_000 }).not.toBeNull();
    await delay(QUIET_MS);
    expect(acceptedContent().filter(({ subject }) => subject === sentRecord.subject).map(({ copyId }) => copyId)).toEqual([sentRecord.copyId]);
    expect(JSON.stringify(acceptedContent())).not.toContain(REFUSED_MARKER);
    expect(JSON.stringify(deliveries.map(({ body }) => body))).not.toContain(REVOKED_MARKER);
    const revoked = await sentView(ada);
    expect(revoked.notSent).toEqual([expect.objectContaining({ copyId: view.notSent[0]!.copyId, status: 'never_sent' })]);
    // What was already sent stays listed with its expiry, until it expires or a separate request asks for its removal.
    expect(revoked.sent.find(({ copyId }) => copyId === sentRecord.copyId)).toMatchObject({ status: 'sent', expiresAt: sentRecord.expiresAt });
    expect(revoked.deletionRequests).toEqual([]);
    expect(deletionRequests()).toEqual([]);

    // The request: the same command twice at once is one request, written once in Fondamenta's register.
    const commandId = newCommandId();
    const [first, second] = await Promise.all([requestDeletion(ada, commandId), requestDeletion(ada, commandId)]);
    expect([first.status, second.status]).toEqual([202, 202]);
    const receipt = await first.json() as { status: string; requestId: string; cursor: string };
    expect(await second.json()).toEqual(receipt);
    expect(receipt).toMatchObject({ status: 'accepted', requestId: expect.any(String) });
    const database = createDatabase(environment!.databaseUrl, 1);
    try {
      expect((await database.pool.query('SELECT 1 FROM deletion_events WHERE object_id = $1', [receipt.requestId])).rowCount).toBe(1);
    } finally {
      await database.pool.end();
    }

    // SSE from the receipt: the local removal, then the remote request delivered but not confirmed.
    const events = await readEvents(ada, receipt.cursor, (received) => received.some(({ data }) => data.requestId === receipt.requestId && data.remote === 'delivered_unconfirmed'));
    const updates = events.filter(({ type, data }) => type === 'telemetry_deletion_updated' && data.requestId === receipt.requestId);
    expect(updates.at(-1)?.data).toMatchObject({ local: 'removed', remote: 'delivered_unconfirmed' });
    expect(updates.some(({ data }) => data.remote === 'confirmed')).toBe(false);

    // The collector received it with pseudonymous identifiers only.
    expect(deletionRequests()).toHaveLength(1);
    const remote = deletionRequests()[0]!;
    expect(remote).toMatchObject({ requestId: receipt.requestId, subject: sentRecord.subject, copyIds: [sentRecord.copyId], reportIds: [report.reportId] });
    for (const absent of [...directIdentities(ada), adaStudy.projectId, adaStudy.sessionId, brunoRecord.copyId, brunoRecord.subject]) expect(remote.raw).not.toContain(absent);

    // The snapshot agrees and never claims a remote completion; the product originals stay with the account.
    const requested = await sentView(ada);
    expect(requested.deletionRequests).toEqual([expect.objectContaining({ requestId: receipt.requestId, commandId, origin: 'learner', local: 'removed', remote: 'delivered_unconfirmed', copyIds: [sentRecord.copyId], reportIds: [report.reportId] })]);
    expect(requested.sent.find(({ copyId }) => copyId === sentRecord.copyId)?.status).toBe('deletion_requested');
    expect(JSON.stringify((await ada.client.getProject(adaStudy.projectId)).conversation?.entries)).toContain(SENT_MARKER);
    expect((await sentView(bruno)).sent.find(({ copyId }) => copyId === brunoRecord.copyId)).toMatchObject({ status: 'sent' });
    expect((await sentView(bruno)).deletionRequests).toEqual([]);
  }, 600_000);

  it('la cancellazione mirata chiede la rimozione delle sole copie riconducibili; i 90 giorni contano dalla raccolta, non dall’invio, e la scadenza lascia gli originali', async () => {
    await start();
    const { projectId } = await study(ada, 'Sessioni di Ada');
    const erasedSession = (await ada.client.getProject(projectId)).focus.activeSessionId!;
    await say(ada, { projectId, sessionId: erasedSession }, `Nella prima sessione ${ERASED_SESSION_MARKER}`);
    await expect.poll(() => recordWith(ERASED_SESSION_MARKER)?.copyId ?? null, { timeout: 30_000 }).not.toBeNull();
    const kept = await study(ada, 'Altro progetto di Ada');
    await say(ada, kept, `Nell'altro progetto ${KEPT_SESSION_MARKER}`);
    await expect.poll(() => recordWith(KEPT_SESSION_MARKER)?.copyId ?? null, { timeout: 30_000 }).not.toBeNull();
    const erasedCopy = recordWith(ERASED_SESSION_MARKER)!;
    const keptCopy = recordWith(KEPT_SESSION_MARKER)!;

    // Targeted erasure by the operator: the CLI prints no content; the request reaches the collector by pseudonym.
    const output = await environment!.runCli(['erase', '--session', erasedSession]);
    expect(output).not.toContain(ERASED_SESSION_MARKER);
    await expect.poll(() => deletionRequests().length, { timeout: 30_000 }).toBe(1);
    const remote = deletionRequests()[0]!;
    expect(remote).toMatchObject({ subject: erasedCopy.subject, copyIds: [erasedCopy.copyId] });
    for (const absent of [...directIdentities(ada), erasedSession, projectId, keptCopy.copyId]) expect(remote.raw).not.toContain(absent);
    await expect.poll(async () => (await sentView(ada)).deletionRequests.map(({ origin, remote: state }) => `${origin}:${state}`), { timeout: 30_000 }).toEqual(['targeted_erasure:delivered_unconfirmed']);
    const afterErase = await sentView(ada);
    expect(afterErase.sent.find(({ copyId }) => copyId === erasedCopy.copyId)?.status).toBe('deletion_requested');
    expect(afterErase.sent.find(({ copyId }) => copyId === keptCopy.copyId)?.status).toBe('sent');

    // A copy collected while the collector refuses is sent days later with its original expiry.
    collectorMode = 'refuse';
    await say(ada, kept, `Raccolto ora, inviato dopo ${LATE_MARKER}`);
    await expect.poll(() => deliveries.some(({ body, status }) => status === 503 && body.includes(LATE_MARKER)), { timeout: 30_000 }).toBe(true);
    const collectedAt = new Date(nowMs).toISOString();
    collectorMode = 'ok';
    await travelTo(START + 2 * DAY);
    await expect.poll(() => recordWith(LATE_MARKER)?.copyId ?? null, { timeout: 30_000 }).not.toBeNull();
    const late = recordWith(LATE_MARKER)!;
    expect(late).toMatchObject({ collectedAt, expiresAt: new Date(START + 90 * DAY).toISOString() });
    expect((await sentView(ada)).sent.find(({ copyId }) => copyId === late.copyId)).toMatchObject({ collectedAt, expiresAt: late.expiresAt, sentAt: new Date(START + 2 * DAY).toISOString() });
    expect(acceptedContent().filter(({ copyId }) => copyId === late.copyId)).toHaveLength(1);

    // After 90 days from collection the copies are gone from «Dati inviati» and are never sent again; the originals stay.
    const sentBefore = deliveries.length;
    await travelTo(START + 90 * DAY + 60_000);
    await expect.poll(async () => (await sentView(ada)).sent.map(({ copyId }) => copyId).filter((copyId) => [keptCopy.copyId, late.copyId].includes(copyId!)), { timeout: 60_000 }).toEqual([]);
    await delay(QUIET_MS);
    expect(deliveries.slice(sentBefore).filter(({ body }) => body.includes(keptCopy.copyId) || body.includes(late.copyId) || body.includes(LATE_MARKER))).toEqual([]);
    const conversation = JSON.stringify((await ada.client.getProject(kept.projectId)).conversation?.entries);
    expect(conversation).toContain(KEPT_SESSION_MARKER);
    expect(conversation).toContain(LATE_MARKER);
  }, 900_000);

  it('cancellazione dell’account, export e restore di Fondamenta non incorporano né riattivano copie o invii cancellati', async () => {
    await start();
    const adaStudy = await study(ada, 'Ada prima del dump');
    await say(ada, adaStudy, `Inviato ${SENT_MARKER}`);
    await expect.poll(() => recordWith(SENT_MARKER)?.copyId ?? null, { timeout: 30_000 }).not.toBeNull();
    const sentRecord = recordWith(SENT_MARKER)!;

    // The account export (F22) leaves telemetry copies out: they are read in «Dati inviati».
    const requested = await fetch(`${environment!.baseUrl}/api/commands/request_data_export`, { method: 'POST', headers: { cookie: ada.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId() }) });
    expect(requested.status).toBe(202);
    await expect.poll(async () => (await (await fetch(`${environment!.baseUrl}/api/account/data-export`, { headers: { cookie: ada.cookie } })).json() as { status: string }).status, { timeout: 300_000 }).toBe('completed');
    const exportView = await (await fetch(`${environment!.baseUrl}/api/account/data-export`, { headers: { cookie: ada.cookie } })).json() as { downloadUrl: string };
    const exported = zipText(Buffer.from(await (await fetch(`${environment!.baseUrl}${exportView.downloadUrl}`, { headers: { cookie: ada.cookie } })).arrayBuffer()));
    expect(exported).toContain(SENT_MARKER);
    expect(exported).not.toContain(sentRecord.copyId);
    expect(exported).not.toContain(sentRecord.subject);

    // A copy waits, refused, when the dump is taken; then Ada asks for the removal of everything.
    collectorMode = 'refuse';
    await say(ada, adaStudy, `Nel dump ${DUMPED_MARKER}`);
    await expect.poll(() => deliveries.some(({ body, status }) => status === 503 && body.includes(DUMPED_MARKER)), { timeout: 30_000 }).toBe(true);
    const dumpDirectory = mkdtempSync(join(tmpdir(), 'mentat-i16-dump-'));
    try {
      const dump = join(dumpDirectory, 'before.dump');
      await environment!.runCli(['dump', '--output', dump]);
      const receipt = await (await requestDeletion(ada, newCommandId())).json() as { requestId: string };
      await expect.poll(async () => (await sentView(ada)).deletionRequests.find(({ requestId }) => requestId === receipt.requestId)?.local ?? null, { timeout: 30_000 }).toBe('removed');
      expect((await sentView(ada)).notSent).toEqual([]);

      // Restore of the earlier dump (F24): the register is applied first, so the waiting copy never leaves and nothing is re-sent.
      await environment!.stopWorkersGracefully();
      await environment!.runCli(['restore', '--input', dump]);
      collectorMode = 'ok';
      const before = deliveries.length;
      await travelTo(START + DAY);
      await delay(QUIET_MS);
      const after = deliveries.slice(before);
      expect(after.filter(({ path }) => path.endsWith('/v1/content') || path.endsWith('/v1/quality')).filter(({ body }) => body.includes(DUMPED_MARKER) || body.includes(sentRecord.copyId))).toEqual([]);
      const restored = await sentView(ada);
      expect(restored.notSent).toEqual([]);
      expect(restored.deletionRequests.find(({ requestId }) => requestId === receipt.requestId)).toMatchObject({ local: 'removed' });
      expect(restored.deletionRequests.find(({ requestId }) => requestId === receipt.requestId)?.remote).not.toBe('confirmed');
      expect(restored.sent.find(({ copyId }) => copyId === sentRecord.copyId)?.status).toBe('deletion_requested');
    } finally {
      rmSync(dumpDirectory, { recursive: true, force: true });
    }

    // Account deletion with «Cancella subito» (F23): Bruno's copies are removed by pseudonym, never by email or account id.
    const brunoStudy = await study(bruno, 'Bruno prima della cancellazione');
    await say(bruno, brunoStudy, `Ultimo messaggio ${BRUNO_MARKER}`);
    await expect.poll(() => recordWith(BRUNO_MARKER)?.copyId ?? null, { timeout: 30_000 }).not.toBeNull();
    const brunoRecord = recordWith(BRUNO_MARKER)!;
    const deletions = deletionRequests().length;
    const deletion = await fetch(`${environment!.baseUrl}/api/commands/request_account_deletion`, {
      method: 'POST', headers: { cookie: bruno.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: newCommandId(), password: bruno.password, confirm: true, immediate: true }),
    });
    expect(deletion.status).toBeLessThan(300);
    await expect.poll(() => deletionRequests().length, { timeout: 60_000 }).toBe(deletions + 1);
    const accountRemote = deletionRequests().at(-1)!;
    expect(accountRemote).toMatchObject({ subject: brunoRecord.subject });
    expect(accountRemote.copyIds).toContain(brunoRecord.copyId);
    for (const absent of [...directIdentities(bruno), 'i16-bruno']) expect(accountRemote.raw).not.toContain(absent);
    expect(accountRemote.raw).not.toContain(sentRecord.subject);
  }, 1_200_000);
});
