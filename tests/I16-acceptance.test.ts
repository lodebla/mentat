// File: tests/I16-acceptance.test.ts
// Reali (integration/mvp): web, worker e Postgres; lavori periodici Contenuti (I13, `POST <origine>/v1/content`, record con `copyId`,
// `subject` pseudonimo, `collectedAt`, `expiresAt`) e Qualità (I14, `POST <origine>/v1/quality`, report con `reportId`); consenso
// d'istanza e dell'account; `mentat erase --session|--project`; orologio iniettato spostato da `environment.restart()`.
// Un solo ambiente per tutto il file: ogni prova ha i propri account, filtra le consegne del collettore per pseudonimo, marcatore o
// richiesta, e l'orologio va solo avanti (le prove che lo spostano sono in fondo e contano dall'istante in cui iniziano).
// API in prova:
// - GET /api/telemetry/sent → { subject, sent: SentEntry[], notSent: NotSentEntry[], deletionRequests: DeletionRequest[], cursor }
//   SentEntry { level: 'content' | 'quality', copyId | reportId, destination, period: { from, to }, collectedAt, sentAt, expiresAt,
//               status: 'sent' | 'deletion_requested' } (un report Qualità d'istanza resta sempre `sent`: non viene cancellato)
//   NotSentEntry { level, copyId, collectedAt, expiresAt, status: 'prepared' | 'never_sent' | 'uncertain' } (preparati e mai partiti; i
//               ritirati per revoca restano `never_sent`; `uncertain` se un invio non ha avuto risposta 2xx né 4xx; nessun testo);
//   DeletionRequest { requestId, commandId | null, origin: 'learner' | 'targeted_erasure' | 'account_deletion', requestedAt,
//               copyIds, local: 'pending' | 'removed', remote: 'pending' | 'delivered_unconfirmed' | 'undeliverable' | 'not_needed' }
//   (`remote` non vale mai 'confirmed': senza servizio, protocollo e credenziali reali una cancellazione remota non è verificabile);
// - POST /api/commands/request_telemetry_deletion { commandId } → 202 { status: 'accepted', requestId, cursor }; stesso commandId →
//   stessa ricevuta, una sola riga nel registro delle cancellazioni di Fondamenta (`deletion_events`, `object_type =
//   'telemetry_request'`, `object_id = requestId`);
// - GET /api/telemetry/sent/events (SSE, `Last-Event-ID` = cursore): `telemetry_deletion_updated` { requestId, local, remote };
// - richiesta di cancellazione al collettore: `POST <origine>/v1/deletions` { requestId, subject, copyIds } (mai `reportId`), solo
//   identificativi pseudonimi; una risposta 2xx dà `delivered_unconfirmed`, mai una conferma;
// - pagina «Dati inviati» su `/telemetry/sent`, sezioni intitolate «Inviati» e «Preparati o mai inviati»;
// - un messaggio e la risposta del Tutor sono due copie, quindi le liste si confrontano con tutte le copie di Ada accettate o rifiutate
//   dal collettore; le parti di F22/F23/F24 del terzo test sono in `/workspace/mentat-shared/acceptance/F22|F23|F24/*-from-I16.md`; la
//   vista porta anche `totals`. Il collettore rifiuta con 422 (solo un 4xx è un rifiuto; un 5xx è un esito incerto); la richiesta non
//   nomina i report Qualità d'istanza, che restano inviati e scadono a 90 giorni, come dice la pagina.
// La rimozione per pseudonimo che chiama la cancellazione di un account (F23) è riprodotta in una transazione, come la farà F23
// (`lockAccountContents`, `requestAccountTelemetryDeletion`, poi la riga dell'account); le tabelle della telemetria sono lette per
// osservare ciò che sopravvive all'account e scritte solo per seminare richieste verso un collettore dismesso.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, lockAccountContents, requestAccountTelemetryDeletion, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Account = { email: string; password: string; cookie: string; client: MentatClient; accountId: string };
type Study = { projectId: string; sessionId: string };
type ContentRecord = { copyId: string; subject: string; category: string; collectedAt: string; expiresAt: string } & Record<string, unknown>;
type SentEntry = { level: 'content' | 'quality'; copyId?: string; reportId?: string; destination: string; period: { from: string; to: string }; collectedAt: string; sentAt: string; expiresAt: string; status: string };
type NotSentEntry = { level: 'content' | 'quality'; copyId: string; collectedAt: string; expiresAt: string; status: 'prepared' | 'never_sent' | 'uncertain' };
type DeletionRequest = { requestId: string; commandId: string | null; origin: string; requestedAt: string; copyIds: string[]; local: string; remote: string };
type SentView = { subject: string; sent: SentEntry[]; notSent: NotSentEntry[]; deletionRequests: DeletionRequest[]; cursor: string };
/** `status` 0: no answer was given. */
type Delivery = { path: string; body: string; status: number };

const DAY = 86_400_000;
const START = Date.parse('2026-03-02T09:00:00.000Z');
const TUTOR_MODEL = 'i16-tutor-model';
const SENT_MARKER = 'inviato_i16_a1';
const REFUSED_MARKER = 'rifiutato_i16_b2';
const REVOKED_MARKER = 'dopoRevoca_i16_c3';
const BRUNO_MARKER = 'bruno_i16_d4';
const BRUNO_LATER_MARKER = 'brunoDopo_i16_e5';
const ERASED_SESSION_MARKER = 'sessioneCancellata_i16_f6';
const KEPT_SESSION_MARKER = 'sessioneRestante_i16_a7';
const LATE_MARKER = 'tardivo_i16_b8';
const DUMPED_MARKER = 'nelDump_i16_c9';
// Shorter than 32 characters: a longer token mixing letters and digits is minimized as a secret before it leaves.
const SENT_BEFORE_REQUEST_MARKER = 'primaRichiesta_i16_d0';

let nowMs = START;
let environment: TestEnvironment;
let database: DatabaseConnection;
let collectorOrigin = '';
/** Content and quality: 'ok' answers 200; 'refuse' 422, an explicit refusal; 'unavailable' 503 (a gateway: not a refusal); 'hang' never answers (the sender gives up at 2 s). */
const REFUSAL = 422;
let collectorMode: 'ok' | 'refuse' | 'unavailable' | 'hang' = 'ok';
/** Deletion requests are refused (503) while true; otherwise they are always accepted. */
let refuseDeletions = false;
const deliveries: Delivery[] = [];
const account = (email: string, password: string): Account => ({ email, password, cookie: '', client: undefined as unknown as MentatClient, accountId: '' });
const admin = account('i16-admin@example.test', 'a-long-i16-admin-password');
const ada = account('i16-ada@example.test', 'a-long-i16-ada-password');
const bruno = account('i16-bruno@example.test', 'a-long-i16-bruno-password');
/** Ada's targeted erasure and expiry, and her request before a dump: learners of their own, so each view starts empty. */
const elena = account('i16-elena@example.test', 'a-long-i16-elena-password');
const fede = account('i16-fede@example.test', 'a-long-i16-fede-password');
/** The account deleted as F23 will do it. */
const departing = account('i16d-bruno@example.test', 'a-long-i16d-bruno-password');
const carla = account('i16d-carla@example.test', 'a-long-i16d-carla-password');
/** Dana shares only Quality. */
const dana = account('i16d-dana@example.test', 'a-long-i16d-dana-password');
const learners = [ada, bruno, elena, fede, departing, carla, dana];

function connect(target: Account): void {
  target.client = new MentatClient({
    baseUrl: environment.baseUrl!,
    fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (target.cookie) headers.set('cookie', target.cookie);
      const response = await fetch(input, { ...init, headers });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) target.cookie = setCookie.split(';', 1)[0] ?? '';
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
    const deletion = path.endsWith('/v1/deletions');
    if (!deletion && collectorMode === 'hang') {
      deliveries.push({ path, body, status: 0 });
      return;
    }
    const status = deletion
      ? (refuseDeletions ? 503 : 200)
      : collectorMode === 'refuse' ? REFUSAL : collectorMode === 'unavailable' ? 503 : 200;
    deliveries.push({ path, body, status });
    response.writeHead(status, { 'content-type': 'application/json' }).end('{}');
  });
});

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

const contentRecords = (answered: (status: number) => boolean): ContentRecord[] => deliveries
  .filter(({ path, status }) => path.endsWith('/v1/content') && answered(status))
  .flatMap(({ body }) => (JSON.parse(body) as { records: ContentRecord[] }).records);
/** Content records the collector accepted (2xx): the only ones actually sent. */
const acceptedContent = () => contentRecords((status) => status === 200);
/** Content records the collector refused (422): handed to it and not taken. */
const refusedRecords = () => contentRecords((status) => status === REFUSAL);
const acceptedQuality = () => deliveries.filter(({ path, status }) => path.endsWith('/v1/quality') && status < 300).map(({ body }) => JSON.parse(body) as { reportId: string; collectedAt: string; expiresAt: string });
const deletionRequests = () => deliveries.filter(({ path }) => path.endsWith('/v1/deletions')).map(({ body }) => ({ raw: body, ...(JSON.parse(body) as { requestId: string; subject: string; copyIds: string[] }) }));
const deletionsOf = (requestId: string) => deletionRequests().filter((request) => request.requestId === requestId);
const recordWith = (marker: string) => acceptedContent().find((record) => JSON.stringify(record).includes(marker));
/** Content records handed without a 2xx (refused, 503 or no answer). */
const unansweredWith = (marker: string) => contentRecords((status) => status !== 200).find((record) => JSON.stringify(record).includes(marker));

/** Restarts web and worker at another instant of the injected clock and logs the given accounts in again. */
async function travelTo(instant: number, again: readonly Account[]): Promise<void> {
  nowMs = instant;
  await environment.restart();
  for (const each of [admin, ...again]) {
    each.cookie = '';
    connect(each);
    await each.client.login({ identifier: each.email, password: each.password });
  }
}

async function study(owner: Account, topic: string): Promise<Study> {
  const { projectId } = await owner.client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Procedere', expectedCapabilities: 'Spiegare' } });
  await expect.poll(async () => (await owner.client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
  const snapshot = await owner.client.getProject(projectId);
  const activation = await owner.client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: snapshot.focus.activationVersion, nodeId: 'node-a' });
  return { projectId, sessionId: activation.refs.sessionId! };
}

/** Sends a message and waits for the Tutor's reply; returns the reply's entry. */
async function say(owner: Account, { projectId, sessionId }: Study, text: string): Promise<string> {
  const tutorEntries = async () => (await owner.client.getProject(projectId)).conversation?.entries.filter((entry) => entry.author === 'tutor') ?? [];
  const before = (await tutorEntries()).length;
  const version = (await owner.client.getProject(projectId)).focus.activationVersion;
  await owner.client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text });
  await expect.poll(async () => (await tutorEntries()).length, { timeout: 90_000 }).toBeGreaterThan(before);
  return (await tutorEntries()).at(-1)!.entryId;
}

/** A conversation whose message the collector accepted. */
async function talk(owner: Account, topic: string, text: string): Promise<Study> {
  const conversation = await study(owner, topic);
  await say(owner, conversation, text);
  await expect.poll(() => recordWith(text)?.copyId ?? null, { timeout: 90_000 }).not.toBeNull();
  return conversation;
}

/** Waits until every Content copy of the account or of the session (the message and the Tutor's reply) was accepted by the collector. */
async function everyCopySent(column: 'account_id' | 'session_id', id: string): Promise<void> {
  await expect.poll(async () => {
    const { waiting, total } = (await database.pool.query<{ waiting: number; total: number }>(
      `SELECT count(*) FILTER (WHERE sent_at IS NULL)::int AS waiting, count(*)::int AS total FROM content_telemetry_copies WHERE ${column} = $1`, [id])).rows[0]!;
    return total > 0 && waiting === 0;
  }, { timeout: 90_000 }).toBe(true);
}

/** Another learner's message accepted: a whole Content run happened since the call, so nothing else sent meanwhile can be read at once. */
async function contentBarrier(topic: string, marker: string): Promise<void> {
  await talk(bruno, topic, `Barriera ${marker}`);
}

async function sentView(owner: Account): Promise<SentView> {
  const response = await fetch(`${environment.baseUrl}/api/telemetry/sent`, { headers: { cookie: owner.cookie } });
  expect(response.status).toBe(200);
  return await response.json() as SentView;
}

function requestDeletion(owner: Account, commandId: string): Promise<Response> {
  return fetch(`${environment.baseUrl}/api/commands/request_telemetry_deletion`, {
    method: 'POST', headers: { cookie: owner.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ commandId }),
  });
}

async function readEvents(owner: Account, lastEventId: string, done: (events: { type: string; data: Record<string, unknown> }[]) => boolean, timeoutMs = 60_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const events: { type: string; data: Record<string, unknown> }[] = [];
  try {
    const response = await fetch(`${environment.baseUrl}/api/telemetry/sent/events`, { headers: { accept: 'text/event-stream', cookie: owner.cookie, 'last-event-id': lastEventId }, signal: controller.signal });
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

const directIdentities = (owner: Account) => [owner.email, owner.accountId, owner.password];

describe('I16 acceptance: «Dati inviati», revoca e cancellazione delle copie telemetriche senza fingere la cancellazione remota', () => {
  beforeAll(async () => {
    const providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
    collectorOrigin = `http://127.0.0.1:${await listen(collector)}`;
    environment = await createTestEnvironment({
      startWeb: true, startWorker: true, clock: { now: () => new Date(nowMs) }, telemetryDestination: collectorOrigin,
      limits: { contentTelemetryIntervalSeconds: 1, qualityTelemetryIntervalSeconds: 1, qualityMinimumLearners: 1 },
    });
    database = createDatabase(environment.databaseUrl, 2);
    connect(admin);
    await admin.client.bootstrap({ code: await createBootstrapCode(environment), email: admin.email, password: admin.password, birthYear: 1985 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    await admin.client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: TUTOR_MODEL,
      endpointCredentialId: credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {} });
    // The administrator authorizes both levels for the instance, not for their own account.
    await admin.client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: true, content: true } });
    for (const learner of learners) {
      learner.accountId = (await admin.client.createAccount({ email: learner.email, password: learner.password, birthYear: 1994 })).accountId;
      connect(learner);
      await learner.client.login({ identifier: learner.email, password: learner.password });
      for (const disclosure of await learner.client.getProviderDisclosures()) await learner.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
      await learner.client.saveTelemetryPreferences({ account: { quality: true, content: learner !== dana } });
    }
  }, 300_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    for (const server of [provider, collector]) {
      if (!server.listening) continue;
      const closed = once(server, 'close');
      server.closeAllConnections();
      server.close();
      await closed;
    }
  }, 60_000);

  it('distingue inviati da preparati, la revoca ferma i nuovi invii e la richiesta di cancellazione è registrata una volta e resta non confermata', async () => {
    collectorMode = 'ok';
    const adaStudy = await study(ada, 'Repliche di Ada');
    const brunoStudy = await study(bruno, 'Repliche di Bruno');

    // Sent: a Content copy and a Quality report with Ada's «Riformula».
    const entryId = await say(ada, adaStudy, `Procedo così ${SENT_MARKER}`);
    await ada.client.rephraseTutorEntry(adaStudy.projectId, { commandId: newCommandId(), sessionId: adaStudy.sessionId, expectedActivationVersion: (await ada.client.getProject(adaStudy.projectId)).focus.activationVersion, entryId, choice: 'example' });
    await say(bruno, brunoStudy, `Procedo anch'io ${BRUNO_MARKER}`);
    await expect.poll(() => recordWith(SENT_MARKER)?.copyId ?? null, { timeout: 90_000 }).not.toBeNull();
    await expect.poll(() => recordWith(BRUNO_MARKER)?.copyId ?? null, { timeout: 90_000 }).not.toBeNull();
    await expect.poll(() => acceptedQuality().length, { timeout: 90_000 }).toBeGreaterThan(0);
    const sentRecord = recordWith(SENT_MARKER)!;
    const brunoRecord = recordWith(BRUNO_MARKER)!;
    const report = acceptedQuality()[0]!;

    // Prepared but refused by the collector: never claimed as sent. A message and the Tutor's reply are two copies: «Dati inviati» lists
    // as not sent exactly the copies of Ada the collector refused and never accepted, the one with the marker among them.
    collectorMode = 'refuse';
    await say(ada, adaStudy, `Questo non parte ${REFUSED_MARKER}`);
    await expect.poll(() => deliveries.some(({ body, status }) => status === REFUSAL && body.includes(REFUSED_MARKER)), { timeout: 90_000 }).toBe(true);
    const refusedRecord = refusedRecords().find((record) => JSON.stringify(record).includes(REFUSED_MARKER))!;
    const refusedOfAda = () => [...new Set(refusedRecords().filter(({ subject }) => subject === sentRecord.subject).map(({ copyId }) => copyId))]
      .filter((copyId) => !acceptedContent().some((record) => record.copyId === copyId)).sort();
    await expect.poll(async () => {
      const listed = (await sentView(ada)).notSent.map(({ copyId }) => copyId).sort();
      return listed.length > 0 && listed.join() === refusedOfAda().join();
    }, { timeout: 90_000 }).toBe(true);
    const adaSent = acceptedContent().filter(({ subject }) => subject === sentRecord.subject).map(({ copyId }) => copyId).sort();

    const view = await sentView(ada);
    expect(view.subject).toBe(sentRecord.subject);
    const sentCopy = view.sent.find(({ copyId }) => copyId === sentRecord.copyId);
    expect(sentCopy).toMatchObject({ level: 'content', destination: collectorOrigin, status: 'sent', collectedAt: sentRecord.collectedAt, expiresAt: sentRecord.expiresAt });
    expect(Date.parse(sentCopy!.expiresAt) - Date.parse(sentCopy!.collectedAt)).toBe(90 * DAY);
    expect(Date.parse(sentCopy!.period.from)).toBeLessThanOrEqual(Date.parse(sentCopy!.collectedAt));
    expect(view.sent.filter(({ level }) => level === 'content').map(({ copyId }) => copyId).sort()).toEqual(adaSent);
    expect(view.sent.find(({ reportId }) => reportId === report.reportId)).toMatchObject({ level: 'quality', destination: collectorOrigin, status: 'sent', expiresAt: report.expiresAt });
    expect(view.sent.filter(({ level }) => level === 'quality').length).toBeGreaterThan(0);
    expect(view.notSent.map(({ copyId }) => copyId).sort()).toEqual(refusedOfAda());
    expect(view.notSent.map(({ copyId }) => copyId)).toContain(refusedRecord.copyId);
    for (const entry of view.notSent) expect(entry).toMatchObject({ level: 'content', status: 'prepared' });
    expect(view.sent.map(({ copyId }) => copyId)).not.toContain(refusedRecord.copyId);
    // Only Ada's own copies, with no text and no direct identity.
    const viewText = JSON.stringify(view);
    for (const absent of [brunoRecord.copyId, brunoRecord.subject, SENT_MARKER, REFUSED_MARKER, ...directIdentities(ada)]) expect(viewText).not.toContain(absent);
    expect(JSON.stringify(await sentView(bruno))).not.toContain(sentRecord.copyId);

    // The personal page says it in words.
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({ baseURL: environment.baseUrl! });
      await context.addCookies([{ name: ada.cookie.split('=')[0]!, value: ada.cookie.slice(ada.cookie.indexOf('=') + 1), url: environment.baseUrl! }]);
      const page = await context.newPage();
      await page.goto('/telemetry/sent');
      const sentSection = page.getByRole('region', { name: 'Inviati', exact: true });
      const notSentSection = page.getByRole('region', { name: 'Preparati o mai inviati', exact: true });
      await expect.poll(() => sentSection.textContent(), { timeout: 60_000 }).toContain(sentRecord.copyId);
      expect(await sentSection.textContent()).toMatch(/Contenuti[\s\S]*Qualità|Qualità[\s\S]*Contenuti/);
      expect(await sentSection.textContent()).toContain(collectorOrigin);
      expect(await sentSection.textContent()).toMatch(/scade/i);
      // The instance's Quality reports are aggregates: a request does not delete them, they expire after 90 days, and the page says so.
      expect(await page.locator('main').textContent()).toMatch(/aggregat[\s\S]*90 giorni/i);
      for (const { copyId } of view.notSent) expect(await notSentSection.textContent()).toContain(copyId);
      expect(await notSentSection.textContent()).not.toContain(sentRecord.copyId);
    } finally {
      await browser.close();
    }

    // Revocation: from the next periodic run nothing of Ada leaves, not even the copies already prepared; Bruno's still does. The
    // collector accepts again only once that run withdrew them, so that a run already in flight at the revocation is not mistaken for it.
    await ada.client.saveTelemetryPreferences({ account: { quality: false, content: false } });
    await expect.poll(async () => {
      const { notSent } = await sentView(ada);
      return notSent.length > 0 && notSent.every(({ status }) => status === 'never_sent');
    }, { timeout: 90_000 }).toBe(true);
    collectorMode = 'ok';
    await say(ada, adaStudy, `Dopo la revoca ${REVOKED_MARKER}`);
    await say(bruno, brunoStudy, `Continuo ${BRUNO_LATER_MARKER}`);
    await expect.poll(() => recordWith(BRUNO_LATER_MARKER)?.copyId ?? null, { timeout: 90_000 }).not.toBeNull();
    // Every copy of Bruno sent, his reply after Ada's last message included: the runs since the revocation are over.
    await everyCopySent('account_id', bruno.accountId);
    expect(acceptedContent().filter(({ subject }) => subject === sentRecord.subject).map(({ copyId }) => copyId).sort()).toEqual(adaSent);
    expect(adaSent).toContain(sentRecord.copyId);
    expect(JSON.stringify(acceptedContent())).not.toContain(REFUSED_MARKER);
    expect(JSON.stringify(deliveries.map(({ body }) => body))).not.toContain(REVOKED_MARKER);
    const revoked = await sentView(ada);
    expect(revoked.notSent.map(({ copyId }) => copyId).sort()).toEqual(view.notSent.map(({ copyId }) => copyId).sort());
    for (const entry of revoked.notSent) expect(entry).toMatchObject({ status: 'never_sent' });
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
    expect((await database.pool.query('SELECT 1 FROM deletion_events WHERE object_id = $1', [receipt.requestId])).rowCount).toBe(1);

    // SSE from the receipt: the local removal, then the remote request delivered but not confirmed.
    const events = await readEvents(ada, receipt.cursor, (received) => received.some(({ data }) => data.requestId === receipt.requestId && data.remote === 'delivered_unconfirmed'));
    const updates = events.filter(({ type, data }) => type === 'telemetry_deletion_updated' && data.requestId === receipt.requestId);
    expect(updates.at(-1)?.data).toMatchObject({ local: 'removed', remote: 'delivered_unconfirmed' });
    expect(updates.some(({ data }) => data.remote === 'confirmed')).toBe(false);

    // The collector received it with pseudonymous identifiers only: every copy of Ada it accepted, never a Quality report of the instance
    // (naming it with Ada's pseudonym would tell who contributed to which aggregate, and delete the other learners' data with hers).
    expect(deletionRequests()).toHaveLength(1);
    const remote = deletionRequests()[0]!;
    expect(remote).toMatchObject({ requestId: receipt.requestId, subject: sentRecord.subject });
    expect([...remote.copyIds].sort()).toEqual(adaSent);
    expect(remote).not.toHaveProperty('reportIds');
    for (const absent of [...directIdentities(ada), adaStudy.projectId, adaStudy.sessionId, brunoRecord.copyId, brunoRecord.subject, report.reportId]) expect(remote.raw).not.toContain(absent);

    // The snapshot agrees and never claims a remote completion; the product originals stay with the account.
    const requested = await sentView(ada);
    expect(requested.deletionRequests).toEqual([expect.objectContaining({ requestId: receipt.requestId, commandId, origin: 'learner', local: 'removed', remote: 'delivered_unconfirmed', copyIds: adaSent })]);
    expect(requested.sent.find(({ copyId }) => copyId === sentRecord.copyId)?.status).toBe('deletion_requested');
    expect(requested.sent.find(({ reportId }) => reportId === report.reportId)).toMatchObject({ level: 'quality', status: 'sent', expiresAt: report.expiresAt });
    expect(JSON.stringify((await ada.client.getProject(adaStudy.projectId)).conversation?.entries)).toContain(SENT_MARKER);
    expect((await sentView(bruno)).sent.find(({ copyId }) => copyId === brunoRecord.copyId)).toMatchObject({ status: 'sent' });
    expect((await sentView(bruno)).deletionRequests).toEqual([]);
  }, 600_000);

  it('removes the copies of a deleted account and asks the collector by pseudonym only, also after the account is gone', async () => {
    collectorMode = 'ok';
    await talk(departing, 'Ultimo progetto di Bruno', 'Ultimo messaggio bruno_i16d_a1');
    await talk(carla, 'Progetto di Carla', 'Messaggio di carla_i16d_b2');
    // Every copy of the exchange is sent before the deletion: the request must name them all.
    await everyCopySent('account_id', departing.accountId);
    const departingSubject = recordWith('bruno_i16d_a1')!.subject;
    const carlaSubject = recordWith('carla_i16d_b2')!.subject;
    const departingCopies = acceptedContent().filter(({ subject }) => subject === departingSubject).map(({ copyId }) => copyId).sort();

    // The deletion of the account, as F23 will do it: the telemetry removal in its transaction, then the account row.
    const client = await database.pool.connect();
    let requestId = '';
    try {
      await client.query('BEGIN');
      await lockAccountContents(client, departing.accountId);
      requestId = await requestAccountTelemetryDeletion(client, { accountId: departing.accountId, now: new Date(nowMs) });
      await client.query('DELETE FROM accounts WHERE id = $1', [departing.accountId]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    await expect.poll(() => deletionsOf(requestId).length, { timeout: 90_000 }).toBe(1);
    const [remote] = deletionsOf(requestId);
    expect(remote).toMatchObject({ requestId, subject: departingSubject });
    expect([...remote!.copyIds].sort()).toEqual(departingCopies);
    expect(remote).not.toHaveProperty('reportIds');
    for (const absent of [departing.email, departing.accountId, departing.password, 'i16d-bruno', carlaSubject, carla.accountId]) expect(remote!.raw).not.toContain(absent);

    // The request outlives the account, in Fondamenta's register too, and is never confirmed.
    await expect.poll(async () => (await database.pool.query<{ remote: string }>('SELECT remote FROM telemetry_deletion_requests WHERE id = $1', [requestId])).rows[0]?.remote, { timeout: 90_000 }).toBe('delivered_unconfirmed');
    expect((await database.pool.query('SELECT account_id, origin, local FROM telemetry_deletion_requests WHERE id = $1', [requestId])).rows).toEqual([{ account_id: null, origin: 'account_deletion', local: 'removed' }]);
    expect((await database.pool.query("SELECT 1 FROM deletion_events WHERE object_type = 'telemetry_request' AND object_id = $1", [requestId])).rowCount).toBe(1);
    expect((await database.pool.query('SELECT 1 FROM content_telemetry_copies WHERE account_id = $1', [departing.accountId])).rowCount).toBe(0);

    // Carla's copies are untouched and keep leaving.
    const carlaView = await carla.client.getTelemetrySent();
    expect(carlaView.deletionRequests).toEqual([]);
    expect(carlaView.sent.filter(({ level }) => level === 'content').every(({ status }) => status === 'sent')).toBe(true);
    expect(carlaView.sent.length).toBeGreaterThan(0);
  }, 600_000);

  it('keeps reachable a copy handed without a 2xx or a refusal (503, no answer): «esito incerto», named by a later erasure', async () => {
    const conversation = await study(carla, 'Collettore dietro un gateway');
    collectorMode = 'unavailable';
    await say(carla, conversation, 'Durante il guasto gateway_i16d_c3');
    await expect.poll(() => unansweredWith('gateway_i16d_c3')?.copyId ?? null, { timeout: 90_000 }).not.toBeNull();
    collectorMode = 'hang';
    await say(carla, conversation, 'Senza risposta silenzio_i16d_d4');
    await expect.poll(() => unansweredWith('silenzio_i16d_d4')?.copyId ?? null, { timeout: 90_000 }).not.toBeNull();
    const gateway = unansweredWith('gateway_i16d_c3')!.copyId;
    const silent = unansweredWith('silenzio_i16d_d4')!.copyId;
    // The collector may hold them: never «prepared» or «never sent».
    await expect.poll(async () => (await carla.client.getTelemetrySent()).notSent.filter(({ copyId }) => [gateway, silent].includes(copyId)).map(({ status }) => status), { timeout: 90_000 }).toEqual(['uncertain', 'uncertain']);

    // The erasure of the session names both in its remote request, before they are ever accepted.
    collectorMode = 'unavailable';
    const before = deletionRequests().length;
    expect(await environment.runCli(['erase', '--session', conversation.sessionId])).toBe('Session erased.');
    await expect.poll(() => deletionRequests().length, { timeout: 90_000 }).toBeGreaterThan(before);
    const named = deletionRequests().slice(before).flatMap(({ copyIds }) => copyIds);
    expect(named).toEqual(expect.arrayContaining([gateway, silent]));
    collectorMode = 'ok';
  }, 600_000);

  it('for a learner sharing only Quality, a request stops her waiting facts, sends no pseudonym and leaves the instance reports sent', async () => {
    collectorMode = 'ok';
    const conversation = await study(dana, 'Solo Qualità');
    const entryId = await say(dana, conversation, 'Una domanda di Dana');
    await dana.client.rephraseTutorEntry(conversation.projectId, { commandId: newCommandId(), sessionId: conversation.sessionId, expectedActivationVersion: (await dana.client.getProject(conversation.projectId)).focus.activationVersion, entryId, choice: 'example' });
    await expect.poll(async () => (await dana.client.getTelemetrySent()).sent.filter(({ level }) => level === 'quality').length, { timeout: 90_000 }).toBeGreaterThan(0);
    const reports = (await dana.client.getTelemetrySent()).sent.filter(({ level }) => level === 'quality').map(({ reportId }) => reportId!);

    const before = deletionRequests().length;
    const receipt = await dana.client.requestTelemetryDeletion({ commandId: newCommandId() });
    // `not_needed` is final: the worker delivers only requests whose remote part is pending.
    await expect.poll(async () => (await dana.client.getTelemetrySent()).deletionRequests.find(({ requestId }) => requestId === receipt.requestId)?.remote, { timeout: 90_000 }).toBe('not_needed');
    expect(deletionRequests().slice(before).filter(({ raw }) => reports.some((reportId) => raw.includes(reportId)))).toEqual([]);
    expect(deletionsOf(receipt.requestId)).toEqual([]);
    const view = await dana.client.getTelemetrySent();
    expect(view.subject).toBeNull();
    expect((await database.pool.query('SELECT 1 FROM content_telemetry_subjects WHERE account_id = $1', [dana.accountId])).rowCount).toBe(0);
    for (const reportId of reports) expect(view.sent.find((entry) => entry.reportId === reportId)).toMatchObject({ status: 'sent' });
    expect((await database.pool.query('SELECT count(*)::int AS kept FROM quality_reports WHERE id = ANY($1::uuid[]) AND records IS NOT NULL', [reports])).rows[0]).toEqual({ kept: reports.length });
    // Her facts still waiting never leave.
    expect((await database.pool.query("SELECT 1 FROM quality_telemetry_sources WHERE account_id = $1 AND state IN ('pending', 'reserved')", [dana.accountId])).rowCount).toBe(0);
  }, 600_000);

  it('delivers a new request while many older ones wait for a dismissed collector', async () => {
    collectorMode = 'ok';
    // Twenty requests of deleted accounts towards a collector that no longer answers, older than any other.
    for (let index = 0; index < 20; index += 1) {
      const requestId = randomUUID();
      await database.pool.query(
        `INSERT INTO telemetry_deletion_requests (id, account_id, origin, requested_at, subject, local, remote) VALUES ($1, NULL, 'account_deletion', $2, $3, 'removed', 'pending')`,
        [requestId, new Date(nowMs - DAY), randomUUID()]);
      await database.pool.query(
        `INSERT INTO telemetry_deletion_items (request_id, object_id, destination, expires_at) VALUES ($1, $2, 'http://127.0.0.1:9', $3)`,
        [requestId, randomUUID(), new Date(nowMs + 80 * DAY)]);
    }
    const conversation = await talk(carla, 'Dopo la dismissione', 'Messaggio da cancellare dismesso_i16d_e5');
    await everyCopySent('session_id', conversation.sessionId);
    const earlier = (await carla.client.getTelemetrySent()).deletionRequests.map(({ requestId }) => requestId);
    expect(await environment.runCli(['erase', '--session', conversation.sessionId])).toBe('Session erased.');
    const created = async () => (await carla.client.getTelemetrySent()).deletionRequests.find(({ requestId }) => !earlier.includes(requestId))?.requestId ?? null;
    await expect.poll(created, { timeout: 90_000 }).not.toBeNull();
    const requestId = (await created())!;
    await expect.poll(() => deletionsOf(requestId).length, { timeout: 90_000 }).toBeGreaterThan(0);
    await expect.poll(async () => (await carla.client.getTelemetrySent()).deletionRequests.find((request) => request.requestId === requestId)?.remote, { timeout: 90_000 }).toBe('delivered_unconfirmed');
  }, 600_000);

  // The clock only moves forward from here: each test counts from the instant it starts.
  it('without a collector that accepts it, the remote deletion stays pending, never confirmed, then undeliverable once what it names expired', async () => {
    refuseDeletions = true;
    try {
      const receipt = await carla.client.requestTelemetryDeletion({ commandId: newCommandId() });
      await expect.poll(async () => (await carla.client.getTelemetrySent()).deletionRequests.find(({ requestId }) => requestId === receipt.requestId)?.local, { timeout: 90_000 }).toBe('removed');
      await expect.poll(() => deletionsOf(receipt.requestId).length, { timeout: 90_000 }).toBeGreaterThan(1);
      const pending = (await carla.client.getTelemetrySent()).deletionRequests.find(({ requestId }) => requestId === receipt.requestId)!;
      expect(pending).toMatchObject({ origin: 'learner', local: 'removed', remote: 'pending' });
      expect(pending.copyIds.length).toBeGreaterThan(0);
      expect((await database.pool.query("SELECT 1 FROM deletion_events WHERE object_type = 'telemetry_request' AND object_id = $1", [receipt.requestId])).rowCount).toBe(1);

      // The copies it names (collected at START, before any move of the clock) expire at the collector 90 days after their collection:
      // past them, nothing is left to deliver.
      await travelTo(START + 90 * DAY + 60_000, [carla, bruno, elena, fede]);
      await expect.poll(async () => (await carla.client.getTelemetrySent()).deletionRequests.find(({ requestId }) => requestId === receipt.requestId)?.remote, { timeout: 90_000 }).toBe('undeliverable');
    } finally {
      refuseDeletions = false;
    }
  }, 600_000);

  // The export (F22), the dump and restore (F24) and the account deletion (F23) of the draft moved to their acceptance
  // (`acceptance/F22|F23|F24/*-from-I16.md`); here the parts that run today: the waiting copy removed by the request never leaves.
  it('la richiesta di cancellazione rimuove anche la copia in attesa, che non parte più, e nulla di ciò che è stato inviato riparte', async () => {
    collectorMode = 'ok';
    const base = nowMs;
    const fedeStudy = await study(fede, 'Ada prima del dump');
    await say(fede, fedeStudy, `Inviato ${SENT_BEFORE_REQUEST_MARKER}`);
    await expect.poll(() => recordWith(SENT_BEFORE_REQUEST_MARKER)?.copyId ?? null, { timeout: 90_000 }).not.toBeNull();
    const sentRecord = recordWith(SENT_BEFORE_REQUEST_MARKER)!;

    // A copy waits, refused; then she asks for the removal of everything.
    collectorMode = 'refuse';
    await say(fede, fedeStudy, `Nel dump ${DUMPED_MARKER}`);
    await expect.poll(() => deliveries.some(({ body, status }) => status === REFUSAL && body.includes(DUMPED_MARKER)), { timeout: 90_000 }).toBe(true);
    const receipt = await (await requestDeletion(fede, newCommandId())).json() as { requestId: string };
    await expect.poll(async () => (await sentView(fede)).deletionRequests.find(({ requestId }) => requestId === receipt.requestId)?.local ?? null, { timeout: 90_000 }).toBe('removed');
    expect((await sentView(fede)).notSent).toEqual([]);

    // The collector accepts again, days later: the waiting copy never leaves and nothing is re-sent.
    collectorMode = 'ok';
    const before = deliveries.length;
    await travelTo(base + DAY, [bruno, elena, fede]);
    await contentBarrier('Barriera dopo la richiesta', 'dopoRichiesta_i16_e1');
    const after = deliveries.slice(before);
    expect(after.filter(({ path }) => path.endsWith('/v1/content') || path.endsWith('/v1/quality')).filter(({ body }) => body.includes(DUMPED_MARKER) || body.includes(sentRecord.copyId))).toEqual([]);
    const later = await sentView(fede);
    expect(later.notSent).toEqual([]);
    expect(later.deletionRequests.find(({ requestId }) => requestId === receipt.requestId)).toMatchObject({ local: 'removed' });
    expect(later.deletionRequests.find(({ requestId }) => requestId === receipt.requestId)?.remote).not.toBe('confirmed');
    expect(later.sent.find(({ copyId }) => copyId === sentRecord.copyId)?.status).toBe('deletion_requested');
    expect(JSON.stringify((await fede.client.getProject(fedeStudy.projectId)).conversation?.entries)).toContain(DUMPED_MARKER);
  }, 1_200_000);

  it('la cancellazione mirata chiede la rimozione delle sole copie riconducibili; i 90 giorni contano dalla raccolta, non dall’invio, e la scadenza lascia gli originali', async () => {
    collectorMode = 'ok';
    const base = nowMs;
    const { projectId } = await study(elena, 'Sessioni di Ada');
    const erasedSession = (await elena.client.getProject(projectId)).focus.activeSessionId!;
    await say(elena, { projectId, sessionId: erasedSession }, `Nella prima sessione ${ERASED_SESSION_MARKER}`);
    await expect.poll(() => recordWith(ERASED_SESSION_MARKER)?.copyId ?? null, { timeout: 90_000 }).not.toBeNull();
    const kept = await study(elena, 'Altro progetto di Ada');
    await say(elena, kept, `Nell'altro progetto ${KEPT_SESSION_MARKER}`);
    await expect.poll(() => recordWith(KEPT_SESSION_MARKER)?.copyId ?? null, { timeout: 90_000 }).not.toBeNull();
    const erasedCopy = recordWith(ERASED_SESSION_MARKER)!;
    const keptCopy = recordWith(KEPT_SESSION_MARKER)!;

    // Targeted erasure by the operator: the CLI prints no content; the request reaches the collector by pseudonym.
    const output = await environment.runCli(['erase', '--session', erasedSession]);
    expect(output).not.toContain(ERASED_SESSION_MARKER);
    const requestsOfElena = () => deletionRequests().filter(({ subject }) => subject === erasedCopy.subject);
    await expect.poll(() => requestsOfElena().length, { timeout: 90_000 }).toBe(1);
    const remote = requestsOfElena()[0]!;
    // The erased session's copies the collector accepted (the message and the Tutor's reply share the pseudonym of the conversation).
    const erasedConversation = acceptedContent().filter(({ conversation }) => conversation === erasedCopy.conversation).map(({ copyId }) => copyId).sort();
    expect(remote).toMatchObject({ subject: erasedCopy.subject });
    expect([...remote.copyIds].sort()).toEqual(erasedConversation);
    expect(remote.copyIds).toContain(erasedCopy.copyId);
    for (const absent of [...directIdentities(elena), erasedSession, projectId, keptCopy.copyId]) expect(remote.raw).not.toContain(absent);
    await expect.poll(async () => (await sentView(elena)).deletionRequests.map(({ origin, remote: state }) => `${origin}:${state}`), { timeout: 90_000 }).toEqual(['targeted_erasure:delivered_unconfirmed']);
    const afterErase = await sentView(elena);
    expect(afterErase.sent.find(({ copyId }) => copyId === erasedCopy.copyId)?.status).toBe('deletion_requested');
    expect(afterErase.sent.find(({ copyId }) => copyId === keptCopy.copyId)?.status).toBe('sent');

    // A copy collected while the collector refuses is sent days later with its original expiry.
    collectorMode = 'refuse';
    await say(elena, kept, `Raccolto ora, inviato dopo ${LATE_MARKER}`);
    await expect.poll(() => deliveries.some(({ body, status }) => status === REFUSAL && body.includes(LATE_MARKER)), { timeout: 90_000 }).toBe(true);
    const collectedAt = new Date(nowMs).toISOString();
    // The collector accepts again only once the clock moved: a periodic run before the move would send it at the old instant.
    await travelTo(base + 2 * DAY, [bruno, elena]);
    collectorMode = 'ok';
    await expect.poll(() => recordWith(LATE_MARKER)?.copyId ?? null, { timeout: 90_000 }).not.toBeNull();
    const late = recordWith(LATE_MARKER)!;
    expect(late).toMatchObject({ collectedAt, expiresAt: new Date(base + 90 * DAY).toISOString() });
    expect((await sentView(elena)).sent.find(({ copyId }) => copyId === late.copyId)).toMatchObject({ collectedAt, expiresAt: late.expiresAt, sentAt: new Date(base + 2 * DAY).toISOString() });
    expect(acceptedContent().filter(({ copyId }) => copyId === late.copyId)).toHaveLength(1);

    // After 90 days from collection the copies are gone from «Dati inviati» and are never sent again; the originals stay.
    const sentBefore = deliveries.length;
    await travelTo(base + 90 * DAY + 60_000, [bruno, elena]);
    await expect.poll(async () => (await sentView(elena)).sent.map(({ copyId }) => copyId).filter((copyId) => [keptCopy.copyId, late.copyId].includes(copyId!)), { timeout: 90_000 }).toEqual([]);
    await contentBarrier('Barriera dopo la scadenza', 'dopoScadenza_i16_f2');
    expect(deliveries.slice(sentBefore).filter(({ body }) => body.includes(keptCopy.copyId) || body.includes(late.copyId) || body.includes(LATE_MARKER))).toEqual([]);
    const conversation = JSON.stringify((await elena.client.getProject(kept.projectId)).conversation?.entries);
    expect(conversation).toContain(KEPT_SESSION_MARKER);
    expect(conversation).toContain(LATE_MARKER);
  }, 900_000);
});
