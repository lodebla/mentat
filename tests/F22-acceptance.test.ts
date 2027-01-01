// File: tests/F22-acceptance.test.ts
//
// Reali (integration/mvp): account, verifica email e cattura SMTP; modelli e avvisi ai provider; progetti, roadmap e patch
// `same_objective`; sessioni del Tutor con allegati; esercizi, valutazione del Reviewer, contestazione; vista tester e ritiro `manual`
// con nota (l'«annotazione» del tester); importazione di una cartella locale (`local:<nome>` sotto MENTAT_REPOSITORY_ROOT/<username>);
// credenziale Git personale; piano «se… allora» (V10), preferenze dei promemoria, rientro e piani di review (V07/V09); decisioni di
// telemetria (I13); archiviazione di progetto (R14) e di allegato (G16); orologio iniettato spostato da `environment.restart()`.
// API verificate:
// - POST /api/commands/request_data_export { commandId } → 202 { status: 'accepted', commandId, exportId, workId, cursor };
//   con un export dello stesso account in corso → 409 { error: 'export_already_active', exportId }; stesso commandId → stessa ricevuta;
// - GET /api/account/data-export → { exportId, status: 'pending' | 'running' | 'completed' | 'expired' | 'failed',
//   progress: { done, total }, requestedAt, completedAt, expiresAt, downloadUrl } | null (l'ultimo export dell'account);
// - GET /api/account/data-export/events (SSE dell'account, `Last-Event-ID` = `cursor` della ricevuta per riprendere):
//   eventi `data_export_progress` { exportId, done, total } e `data_export_completed` { exportId, expiresAt };
// - GET <downloadUrl> (= /api/account/data-export/:exportId/download) → 200 application/zip al solo proprietario; 404 a chiunque altro
//   (amministratore compreso), 401 senza sessione, 410 dopo la scadenza;
// - GET /api/account/notifications → [{ kind: 'data_export_ready', exportId, createdAt }] (notifica nell'app);
// - ZIP (deflate o store, niente ZIP64): `README.md` (documentazione per categoria), `manifest.json` { formatVersion, exportedAt,
//   accountId, categories: [{ id, producer, file, schemaVersion, description }] }, un file JSON per categoria (`data/<id>.json`) con
//   `schemaVersion`, `category` e `records`, `sessions/<projectId>/<sessionId>.md`, `attachments/<projectId>/<attachmentId>/<nome originale>`;
//   l'archivio sta in `<MENTAT_EXPORT_DIR>/<exportId>.zip` (`environment.exportDirectory` nei test) e alla scadenza il file è cancellato;
//   categorie attese (id): account, projects, roadmap_revisions, sessions, evidences, contestations, concessions, annotations,
//   review_plans, review_reentries, memory_snapshots, elo_history, preferences, reminders, return_plan, consents,
//   telemetry_decisions, repositories, attachments;
// - un promemoria inviato è un dato del learner (categoria `reminders`, con la data di invio), mai una copia del messaggio.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment, type TestEnvironmentOptions } from '../packages/testing/src/index';

type Jar = { cookie: string };
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
type Learner = { email: string; username: string; jar: Jar; client: MentatClient; accountId: string };
type ExportView = {
  exportId: string; status: 'pending' | 'running' | 'completed' | 'expired' | 'failed'; progress: { done: number; total: number };
  requestedAt: string; completedAt: string | null; expiresAt: string | null; downloadUrl: string | null;
};
type Receipt = { status: 'accepted'; commandId: string; exportId: string; workId: string; cursor: string };
type Manifest = { formatVersion: string; exportedAt: string; accountId: string; categories: { id: string; producer: string; file: string; schemaVersion: string; description: string }[] };
type SseEvent = { id: string; type: string; data: Record<string, unknown> };

const ADMIN_EMAIL = 'f22-admin@example.test';
const PASSWORD = 'a-long-f22-password';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse('2026-01-05T07:00:00.000Z');
const performanceId = crypto.randomUUID();
// Markers of the learner's own data: each must reach the export.
const MESSAGE_A = 'Messaggio di Ada f22: uso le repliche asincrone';
const NOTE_TEXT = '# Appunti di Ada f22\nIl ritardo di replica cresce col carico.\n';
const ANSWER_A = 'Risposta di Ada f22: la chiave del cliente è una sola';
const CONTEST_A = 'Contestazione di Ada f22: ho citato la chiave';
const REPLY_A = 'Hai citato la chiave. Controlla se hai anche spiegato quale riga identifica.';
const ANNOTATION_A = 'Annotazione di Ada f22: item ambiguo sul cliente';
const RETURN_PLAN_A = 'finisco il caffè f22';
const ARCHIVED_MESSAGE_A = 'Messaggio di Ada f22 nel progetto archiviato';
const REVISED_STATEMENT = 'Spiegare t1 con un esempio f22';
// Data that must never reach it.
const RESERVED_POOL = 'domanda-riservata-mai-somministrata-f22';
const REPOSITORY_CODE = 'const segretoDelRepositoryF22 = 42;';
const GIT_SECRET = 'git-personal-readonly-token-f22-9911';
const MESSAGE_B = 'Messaggio di Bruno f22';
const ANSWER_B = 'Risposta di Bruno f22';
const RETURN_PLAN_B = 'chiudo il portatile f22';
const CATEGORIES = [
  'account', 'projects', 'roadmap_revisions', 'sessions', 'evidences', 'contestations', 'concessions', 'annotations', 'review_plans',
  'review_reentries', 'memory_snapshots', 'elo_history', 'preferences', 'reminders', 'return_plan', 'consents', 'telemetry_decisions',
  'repositories', 'attachments',
];

let nowMs = START;
let environment: TestEnvironment | undefined;
let provider: Server | undefined;
let providerUrl = '';
let smtp: { url: string; messages: string[]; close(): Promise<void> } | undefined;
let adminJar: Jar = { cookie: '' };
let admin: MentatClient;
let nextPatch: unknown = null;
let fixtureDirectory = '';
let repositoryCommit = '';
const learners: Learner[] = [];
const previousRepositoryRoot = process.env.MENTAT_REPOSITORY_ROOT;

function fetchWith(jar: Jar): typeof fetch {
  return async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (jar.cookie) headers.set('cookie', jar.cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) jar.cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  };
}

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

/** t1: an open answer graded by the Reviewer; t2: items that are prepared but never administered. */
function itemFor(itemId: string, targetId: string, targetRevision: string): object {
  const common = { itemId, knowledgeTarget: targetId, targetRevision, memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, estimatedDurationSeconds: 45, version: 1, status: 'draft' };
  if (targetId === 't2') return { ...common, type: 'completion', prompt: `${RESERVED_POOL}: quale join? (${itemId})`, ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }] };
  return {
    ...common, type: 'open_short', prompt: `Perché un ordine ha un solo cliente? (${itemId})`, referenceAnswer: 'La chiave del cliente.',
    evaluation: { criteria: [{ id: 'c1', text: 'Parla della chiave del cliente', measurement: 'recall' }, { id: 'c2', text: 'Dice che il cliente è uno solo', measurement: 'recall' }] },
  };
}

let generated = 0;
const providerServer = createServer((request, response) => {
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
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [
          { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare t1', requiredLevel: 2 },
          { id: 't2', conceptId: 'subquery', revision: '1', statement: 'Spiegare t2', requiredLevel: 2 },
        ],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery'] }],
      });
    } else if (input.model === 'generator' && name === 'submit_exercise_decision') {
      stream(response, input.model, name, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(userText(input)) as { draft?: object }).draft });
    } else if (input.model === 'generator') {
      const preparation = JSON.parse(userText(input)) as { itemId?: string; targetId?: string; targetRevision?: string };
      stream(response, input.model, 'submit_exercise_draft', { item: itemFor(preparation.itemId ?? `f22-item-${++generated}`, preparation.targetId ?? 't1', preparation.targetRevision ?? '1') });
    } else if (input.model === 'solver') {
      stream(response, input.model, 'submit_solver_feedback', { answer: 'La chiave del cliente.', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
    } else if (input.model === 'reviewer') {
      // A met criterion quotes the answer verbatim: an answer without the words leaves it unmet (null quote).
      const answer = (JSON.parse(userText(input)) as { learnerAnswer: string }).learnerAnswer;
      const verdict = (id: string, quote: string) => (answer.includes(quote) ? { id, met: true, quote } : { id, met: false, quote: null });
      stream(response, input.model, name, { criteria: [verdict('c1', 'chiave del cliente'), verdict('c2', 'una sola')], misconceptions: [], flags: [] });
    } else if (name === 'explain_contestation') {
      stream(response, input.model, name, { message: REPLY_A });
    } else if (input.model === 'tutor') {
      stream(response, input.model, 'explain', { conceptId: 'joins', intent: 'Rispondere', presentation: { message: 'Va bene, ripassiamo le join.' } });
    } else {
      response.writeHead(500).end();
    }
  });
});

// SMTP capture at the system boundary (same protocol subset as tests/V06-acceptance.test.ts).
async function createSmtpCapture(): Promise<{ url: string; messages: string[]; close(): Promise<void> }> {
  const messages: string[] = [];
  const server = createTcpServer((socket) => {
    let buffer = '';
    let receiving = false;
    socket.write('220 mentat-test ESMTP\r\n');
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      while (true) {
        if (receiving) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          messages.push(buffer.slice(0, end).replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/gi, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))));
          buffer = buffer.slice(end + 5);
          receiving = false;
          socket.write('250 message accepted\r\n');
          continue;
        }
        const lineEnd = buffer.indexOf('\r\n');
        if (lineEnd < 0) return;
        const line = buffer.slice(0, lineEnd).toUpperCase();
        buffer = buffer.slice(lineEnd + 2);
        if (line.startsWith('DATA')) { receiving = true; socket.write('354 end with <CR><LF>.<CR><LF>\r\n'); }
        else if (line.startsWith('QUIT')) { socket.write('221 closing connection\r\n'); socket.end(); return; }
        else socket.write('250 mentat-test\r\n');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The SMTP capture did not bind.');
  return { url: `smtp://127.0.0.1:${address.port}`, messages, close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) };
}

/** A ZIP read with nothing but the format: the export must be readable without the database or Mentat. */
function readZip(archive: Buffer): Map<string, Buffer> {
  let end = archive.length - 22;
  while (end >= 0 && archive.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error('Not a ZIP archive.');
  const entries = new Map<string, Buffer>();
  const count = archive.readUInt16LE(end + 10);
  let offset = archive.readUInt32LE(end + 16);
  for (let index = 0; index < count; index += 1) {
    if (archive.readUInt32LE(offset) !== 0x02014b50) throw new Error('Corrupt ZIP central directory.');
    const method = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const localOffset = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const start = localOffset + 30 + archive.readUInt16LE(localOffset + 26) + archive.readUInt16LE(localOffset + 28);
    const data = archive.subarray(start, start + compressedSize);
    if (method !== 0 && method !== 8) throw new Error(`Unsupported ZIP method ${method} for ${name}.`);
    entries.set(name, method === 0 ? Buffer.from(data) : inflateRawSync(data));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Reads the account's SSE until `done` holds (or the deadline passes, returning what arrived). */
async function readEvents(jar: Jar, lastEventId: string, done: (events: SseEvent[]) => boolean, timeoutMs = 120_000): Promise<SseEvent[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const events: SseEvent[] = [];
  try {
    const response = await fetch(`${environment!.baseUrl}/api/account/data-export/events`, {
      headers: { accept: 'text/event-stream', cookie: jar.cookie, 'last-event-id': lastEventId }, signal: controller.signal,
    });
    expect(response.status).toBe(200);
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let boundary = buffer.indexOf('\n\n'); boundary >= 0; boundary = buffer.indexOf('\n\n')) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const event: SseEvent = { id: '', type: 'message', data: {} };
        let data = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('id:')) event.id = line.slice(3).trim();
          else if (line.startsWith('event:')) event.type = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (!data) continue;
        event.data = JSON.parse(data) as Record<string, unknown>;
        events.push(event);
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

async function getJson<T>(path: string, jar: Jar): Promise<T> {
  const response = await fetchWith(jar)(`${environment!.baseUrl}${path}`);
  expect(response.status).toBe(200);
  return await response.json() as T;
}

function command(name: string, body: object, jar: Jar): Promise<Response> {
  return fetchWith(jar)(`${environment!.baseUrl}/api/commands/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

async function start(options: Partial<TestEnvironmentOptions>): Promise<void> {
  nowMs = START;
  generated = 0;
  learners.length = 0;
  adminJar = { cookie: '' };
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true, clock: { now: () => new Date(nowMs) }, ...options });
  admin = new MentatClient({ baseUrl: environment.baseUrl!, fetch: fetchWith(adminJar) });
  await admin.bootstrap({ code: await createBootstrapCode(environment), email: ADMIN_EMAIL, password: PASSWORD, birthYear: 1980 });
  if (smtp) {
    await expect.poll(() => smtp!.messages.length).toBeGreaterThan(0);
    const token = smtp.messages[0]?.match(/[?&]token=([A-Za-z0-9_-]+)/)?.[1];
    if (!token) throw new Error('The verification email did not contain its one-time token.');
    await admin.verifyEmail({ token });
    await admin.login({ identifier: ADMIN_EMAIL, password: PASSWORD });
    smtp.messages.length = 0;
  }
  await admin.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
    await admin.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
}

async function enrol(email: string, username: string): Promise<Learner> {
  const account = await admin.createAccount({ email, username, password: PASSWORD, birthYear: 1995 });
  if (smtp) {
    await expect.poll(() => smtp!.messages.filter((message) => message.includes(email)).length).toBeGreaterThan(0);
    const token = smtp.messages.filter((message) => message.includes(email)).at(-1)?.match(/[?&]token=([A-Za-z0-9_-]+)/)?.[1];
    if (!token) throw new Error('The learner verification email did not contain its one-time token.');
    await admin.verifyEmail({ token });
  }
  const learner: Learner = { email, username, jar: { cookie: '' }, client: admin, accountId: account.accountId };
  await signIn(learner);
  for (const disclosure of await learner.client.getProviderDisclosures()) await learner.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  learners.push(learner);
  return learner;
}

async function signIn(learner: Learner): Promise<void> {
  learner.jar.cookie = '';
  learner.client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: fetchWith(learner.jar) });
  await learner.client.login({ identifier: learner.username, password: PASSWORD });
}

/** Moves the injected clock: web and worker restart and read it again; everybody signs in again (an access, never study). */
async function travelTo(instant: number): Promise<void> {
  nowMs = instant;
  await environment!.restart();
  adminJar.cookie = '';
  admin = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: fetchWith(adminJar) });
  await admin.login({ identifier: ADMIN_EMAIL, password: PASSWORD });
  for (const learner of learners) await signIn(learner);
}

async function approvedProject(learner: Learner, topic: string): Promise<string> {
  const { client } = learner;
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 120_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version! });
  const preparations: AcceptedReceipt[] = [];
  for (const targetId of ['t1', 't1', 't2']) preparations.push(await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 }));
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    return preparations.every(({ workId }) => snapshot.exercisePreparations?.some((entry) => entry.workId === workId && entry.status === 'admitted'));
  }, { timeout: 180_000 }).toBe(true);
  return projectId;
}

/** «Parti da qui» on Join and one message to the Tutor, with attachments if given; returns the session. */
async function talk(learner: Learner, projectId: string, text: string, attachments?: { name: string; contentBase64: string }[]): Promise<string> {
  const { client } = learner;
  const snapshot = await client.getProject(projectId);
  const sessionId = snapshot.focus.activeSessionId
    ?? (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: snapshot.focus.activationVersion, nodeId: 'joins' })).refs.sessionId!;
  const focus = (await client.getProject(projectId)).focus;
  const known = new Set(((await client.getProject(projectId)).conversation?.entries ?? []).map(({ entryId }) => entryId));
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: focus.activationVersion, text, ...(attachments ? { attachments } : {}) });
  await expect.poll(async () => ((await client.getProject(projectId)).conversation?.entries ?? []).some((entry) => entry.author === 'tutor' && !known.has(entry.entryId)), { timeout: 60_000 }).toBe(true);
  return sessionId;
}

/** An open answer on t1, graded by the Reviewer: a valid level 1 pass first, so that the study exercise is of level 2. */
async function answerOpen(learner: Learner, projectId: string, text: string): Promise<{ exerciseId: string; itemId: string; prompt: string }> {
  const { client } = learner;
  await seedStudyPass(environment!.databaseUrl, { projectId, targetId: 't1', at: new Date(nowMs) });
  const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text } } });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
  const item = (await client.getExercise(projectId, exerciseId)).item!;
  return { exerciseId, itemId: item.itemId, prompt: (item as unknown as { prompt: string }).prompt };
}

async function requestExport(learner: Learner, commandId = newCommandId()): Promise<Response> {
  return command('request_data_export', { commandId }, learner.jar);
}

async function completedExport(learner: Learner): Promise<ExportView> {
  await expect.poll(async () => (await getJson<ExportView | null>('/api/account/data-export', learner.jar))?.status ?? null, { timeout: 300_000 }).toBe('completed');
  return (await getJson<ExportView>('/api/account/data-export', learner.jar));
}

async function download(url: string, jar: Jar | null): Promise<Response> {
  return fetch(`${environment!.baseUrl}${url}`, { headers: jar?.cookie ? { cookie: jar.cookie } : {} });
}

const text = (entries: Map<string, Buffer>, name: string) => entries.get(name)!.toString('utf8');
const json = <T>(entries: Map<string, Buffer>, name: string) => JSON.parse(text(entries, name)) as T;

describe('F22 acceptance: esportazione personale completa, solo del proprietario, senza segreti né dati altrui, che scade dopo sette giorni', () => {
  beforeAll(async () => {
    // A committed local repository of the learner: the export keeps its URL and commit, never its code.
    fixtureDirectory = mkdtempSync(join(tmpdir(), 'mentat-f22-'));
    const folder = join(fixtureDirectory, 'local', 'f22ada', 'repo');
    mkdirSync(folder, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: folder, stdio: 'ignore' });
    git('init', '-b', 'main');
    git('config', 'user.email', 'fixture@example.test');
    git('config', 'user.name', 'Fixture');
    writeFileSync(join(folder, 'segreto.ts'), `${REPOSITORY_CODE}\n`);
    git('add', '.');
    git('commit', '-m', 'fixture');
    repositoryCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: folder, encoding: 'utf8' }).trim();
    process.env.MENTAT_REPOSITORY_ROOT = join(fixtureDirectory, 'local');

    provider = providerServer;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    providerUrl = `http://127.0.0.1:${address.port}/v1`;
  });

  afterEach(async () => {
    await environment?.close();
    environment = undefined;
    await smtp?.close();
    smtp = undefined;
  }, 60_000);

  afterAll(async () => {
    if (previousRepositoryRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT;
    else process.env.MENTAT_REPOSITORY_ROOT = previousRepositoryRoot;
    if (fixtureDirectory) rmSync(fixtureDirectory, { recursive: true, force: true });
    if (provider?.listening) {
      const closed = once(provider, 'close');
      provider.close();
      await closed;
    }
  }, 60_000);

  it('lo ZIP documentato contiene ogni dato personale, anche dei progetti archiviati, ed esclude segreti, pool, copie e dati altrui; solo il proprietario lo scarica', async () => {
    smtp = await createSmtpCapture();
    await start({ smtp: { url: smtp.url, from: 'no-reply@example.test' } });
    const ada = await enrol('f22-ada@example.test', 'f22ada');
    const bruno = await enrol('f22-bruno@example.test', 'f22bruno');

    // Another learner's data on the same instance.
    const brunoProject = await approvedProject(bruno, 'Join di Bruno');
    await talk(bruno, brunoProject, MESSAGE_B);
    await answerOpen(bruno, brunoProject, ANSWER_B);
    expect((await command('save_return_plan', { commandId: newCommandId(), text: RETURN_PLAN_B }, bruno.jar)).status).toBeLessThan(300);

    // An archived project of hers. First: her last study must be in a project still active, because the return of a learner whose
    // last study is in an archived project explains nothing (R14) and the plan then shows no return.
    const archivedProject = await approvedProject(ada, 'Join archiviate di Ada');
    await talk(ada, archivedProject, ARCHIVED_MESSAGE_A);
    await ada.client.archiveProject(archivedProject, { commandId: newCommandId() });

    // Ada's project: conversation with an attachment, an evaluated open answer, her tester annotation and her contestation.
    const projectId = await approvedProject(ada, 'Join di Ada');
    const { refs: notes } = await ada.client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'append', markdown: '# Le join di Ada' } });
    await expect(bruno.client.getNotebook(projectId)).rejects.toMatchObject({ status: 404 });
    await expect(bruno.client.getNotebookDocument(projectId, notes.sourceId!)).rejects.toMatchObject({ status: 404 });
    await expect(bruno.client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'append', markdown: 'Non mio' } })).rejects.toMatchObject({ status: 404 });
    const sessionId = await talk(ada, projectId, MESSAGE_A, [{ name: 'appunti.md', contentBase64: Buffer.from(NOTE_TEXT).toString('base64') }]);
    const attachment = (await ada.client.getProject(projectId)).attachments![0]!;
    const answered = await answerOpen(ada, projectId, ANSWER_A);

    // Her tester annotation: a manual retirement with its note. Before the contestation, which retires the item itself (E16) and
    // would make a later manual retirement a conflict; a contestation of an item already retired by hand is still recorded.
    await admin.updateAccount(ada.accountId, { testerViewEnabled: true });
    await ada.client.setTesterView({ active: true });
    await ada.client.retireExerciseItem(projectId, { commandId: newCommandId(), itemId: answered.itemId, note: ANNOTATION_A });
    expect((await ada.client.contestEvaluation(projectId, { commandId: newCommandId(), exerciseId: answered.exerciseId, reason: CONTEST_A })).status).toBeDefined();
    await expect.poll(() => ada.client.getExercise(projectId, answered.exerciseId), { timeout: 60_000 })
      .toMatchObject({ contestation: { reply: { status: 'answered', message: REPLY_A } } });
    // A second answer on t1, not contested: the contested evidence no longer counts for memory (E16), this one keeps a review due on
    // her return, ten days later, and is her last study, in a project still active.
    await answerOpen(ada, projectId, ANSWER_A);

    // A revision of t1 (roadmap patch `same_objective`).
    nextPatch = { operations: [{ type: 'update_target', targetId: 't1', change: { kind: 'same_objective', statement: REVISED_STATEMENT, requiredLevel: 2 } }] };
    const roadmapVersion = (await ada.client.getProject(projectId)).roadmap!.version!;
    await ada.client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: roadmapVersion, request: 'Precisa t1 con un esempio' });
    await expect.poll(async () => (await ada.client.getProject(projectId)).roadmapPatch?.status ?? null, { timeout: 90_000 }).toBe('proposed');
    const proposed = await ada.client.getProject(projectId);
    const confirmed = await fetchWith(ada.jar)(`${environment!.baseUrl}/api/projects/${projectId}/commands/confirm_roadmap_patch`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: newCommandId(), workId: proposed.roadmapPatch!.workId, expectedRoadmapVersion: proposed.roadmap!.version, expectedPatchVersion: proposed.roadmapPatch!.version }),
    });
    expect(confirmed.status).toBe(200);
    await expect.poll(async () => (await ada.client.getProject(projectId)).roadmap!.version, { timeout: 60_000 }).toBeGreaterThan(roadmapVersion);

    // A personal Git credential (a secret) and her local repository. The credential goes first: a project's id names its Git source only
    // while the project has none, and the local source (`local:`) has no HTTPS origin to bind a token to.
    const git = await fetchWith(ada.jar)(`${environment!.baseUrl}/api/account/git-credentials`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceId: projectId, origin: 'https://git.example.test', token: GIT_SECRET }),
    });
    expect(git.status).toBe(200);
    await ada.client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo' });
    await expect.poll(async () => (await ada.client.getProject(projectId)).repositoryImport?.status ?? null, { timeout: 60_000 }).toBe('completed');

    // Return plan with its reminder (V10), telemetry decisions changed twice (I13), the attachment archived but still present.
    expect((await command('save_return_plan', { commandId: newCommandId(), text: RETURN_PLAN_A, reminder: { enabled: true, channel: 'email', localTime: '09:00', timeZone: 'UTC' } }, ada.jar)).status).toBeLessThan(300);
    await ada.client.saveTelemetryPreferences({ account: { quality: true, content: false } });
    await ada.client.saveTelemetryPreferences({ account: { quality: false, content: false } });
    await ada.client.archiveAttachment(projectId, { commandId: newCommandId(), attachmentId: attachment.attachmentId });

    // Ten days later at 09:05: a return with its plan, and a reminder sent.
    await travelTo(START + 10 * DAY + 2 * HOUR + 5 * 60_000);
    const plan = await ada.client.getReviewPlan();
    expect(plan.reentry).not.toBeNull();
    await expect.poll(() => smtp!.messages.filter((message) => message.includes(ada.email)).length, { timeout: 60_000 }).toBeGreaterThan(0);
    const elo = await ada.client.getTesterElo(projectId);
    const lastSeq = Math.max(...(await ada.client.getProjectEventHistory(projectId, undefined, 1)).events.map(({ seq }) => seq));
    const memory = (await getJson<{ memory: { eventId: string }[] }>(`/api/projects/${projectId}/memory?atSeq=${lastSeq}`, ada.jar)).memory;
    const disclosures = await ada.client.getProviderDisclosures();
    smtp.messages.length = 0;

    // The export: one receipt, then a completed snapshot.
    const requested = await requestExport(ada);
    expect(requested.status).toBe(202);
    const receipt = await requested.json() as Receipt;
    expect(receipt).toMatchObject({ status: 'accepted', exportId: expect.any(String) });
    const view = await completedExport(ada);
    expect(view.exportId).toBe(receipt.exportId);
    expect(Date.parse(view.expiresAt!) - Date.parse(view.completedAt!)).toBe(7 * DAY);

    // Notified in the app and by email, with the link and its deadline, never with the data.
    expect(await getJson<{ kind: string; exportId: string }[]>('/api/account/notifications', ada.jar)).toContainEqual(expect.objectContaining({ kind: 'data_export_ready', exportId: view.exportId }));
    // Exactly one email about this export, matched by recipient and export id (a reminder of the same day is another message).
    await expect.poll(() => smtp!.messages.filter((message) => message.includes(ada.email) && message.includes(view.exportId)).length, { timeout: 60_000 }).toBe(1);
    const mail = smtp.messages.find((message) => message.includes(ada.email) && message.includes(view.exportId))!;
    expect(mail).toContain(view.exportId);
    expect(mail).toMatch(/7 giorni|sette giorni/);
    for (const secret of [MESSAGE_A, ANSWER_A, RETURN_PLAN_A, NOTE_TEXT.trim()]) expect(mail).not.toContain(secret);
    expect(smtp.messages.filter((message) => message.includes(bruno.email))).toEqual([]);

    // Only the owner downloads it: not another learner who knows the URL, not the administrator, not without a session.
    expect((await download(view.downloadUrl!, bruno.jar)).status).toBe(404);
    expect((await download(view.downloadUrl!, adminJar)).status).toBe(404);
    expect((await download(view.downloadUrl!, null)).status).toBe(401);
    expect(await getJson<ExportView | null>('/api/account/data-export', bruno.jar)).toBeNull();
    expect(JSON.stringify(await admin.listAccounts())).not.toContain(view.exportId);
    const response = await download(view.downloadUrl!, ada.jar);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/application\/zip/);
    const entries = readZip(Buffer.from(await response.arrayBuffer()));

    // Documented, versioned, one file per declared category.
    const manifest = json<Manifest>(entries, 'manifest.json');
    expect(manifest).toMatchObject({ formatVersion: expect.any(String), accountId: ada.accountId });
    expect(manifest.categories.map(({ id }) => id)).toEqual(expect.arrayContaining(CATEGORIES));
    const readme = text(entries, 'README.md');
    for (const category of manifest.categories) {
      expect(category).toMatchObject({ producer: expect.any(String), schemaVersion: expect.any(String), description: expect.stringMatching(/\S/) });
      expect(entries.has(category.file)).toBe(true);
      expect(json<{ schemaVersion: string }>(entries, category.file).schemaVersion).toBe(category.schemaVersion);
      expect(readme).toContain(category.id);
    }
    expect(readme).not.toMatch(/(puoi|potrai|si può|è possibile|consente di|permette di) (re)?importar/i);
    const fileOf = (id: string) => text(entries, manifest.categories.find((category) => category.id === id)!.file);
    expect(fileOf('notebook')).toContain(notes.sourceId);
    expect(text(entries, `notebook/${projectId}/Appunti.md`)).toBe('# Le join di Ada');

    // Every personal datum, in its category.
    const sessions = [...entries.keys()].filter((name) => name.startsWith('sessions/') && name.endsWith('.md'));
    expect(sessions).toContain(`sessions/${projectId}/${sessionId}.md`);
    expect(text(entries, `sessions/${projectId}/${sessionId}.md`)).toContain(MESSAGE_A);
    expect(text(entries, `sessions/${projectId}/${sessionId}.md`)).toContain('Va bene, ripassiamo le join.');
    expect(sessions.some((name) => name.startsWith(`sessions/${archivedProject}/`) && text(entries, name).includes(ARCHIVED_MESSAGE_A))).toBe(true);
    expect(fileOf('projects')).toContain(archivedProject);
    expect(fileOf('projects')).toMatch(/"archived"/);
    expect(fileOf('roadmap_revisions')).toContain('Spiegare t1');
    expect(fileOf('roadmap_revisions')).toContain(REVISED_STATEMENT);
    expect(fileOf('evidences')).toContain(ANSWER_A);
    expect(fileOf('evidences')).toContain(answered.prompt);
    expect(fileOf('evidences')).toContain(REPLY_A);
    expect(fileOf('contestations')).toContain(CONTEST_A);
    expect(fileOf('concessions')).toContain('t1');
    expect(fileOf('annotations')).toContain(ANNOTATION_A);
    expect(fileOf('review_plans')).toContain(plan.planDay);
    expect(fileOf('review_reentries')).toContain(plan.reentry!.eventId);
    for (const { eventId } of memory) expect(fileOf('memory_snapshots')).toContain(eventId);
    for (const { prediction } of elo.administrations) expect(fileOf('elo_history')).toContain(prediction.predictionId);
    expect(fileOf('preferences')).toMatch(/"localTime":\s*"09:00"/);
    expect(fileOf('reminders')).toContain(new Date(nowMs).toISOString().slice(0, 10));
    expect(fileOf('return_plan')).toContain(RETURN_PLAN_A);
    for (const { disclosureId } of disclosures) expect(fileOf('consents')).toContain(disclosureId);
    const decisions = json<{ records: { authorAccountId: string; level: string; enabled: boolean; decidedAt: string }[] }>(entries, manifest.categories.find(({ id }) => id === 'telemetry_decisions')!.file).records;
    expect(decisions.filter(({ authorAccountId, level }) => authorAccountId === ada.accountId && level === 'quality').map(({ enabled }) => enabled)).toEqual(expect.arrayContaining([true, false]));
    expect(fileOf('repositories')).toContain('local:repo');
    expect(fileOf('repositories')).toContain(repositoryCommit);
    // The archived attachment is still present: its original bytes are in the archive.
    const original = [...entries.keys()].find((name) => name.startsWith(`attachments/${projectId}/${attachment.attachmentId}/`));
    expect(original).toBeDefined();
    expect(entries.get(original!)!.equals(Buffer.from(NOTE_TEXT))).toBe(true);

    // Nothing that is not hers or not product data: secrets, the unadministered pool, repository copies, telemetry copies, other accounts.
    const everything = [...entries.values()].map((content) => content.toString('utf8')).join('\n');
    for (const absent of [GIT_SECRET, PASSWORD, REPOSITORY_CODE, RESERVED_POOL, providerUrl, MESSAGE_B, ANSWER_B, RETURN_PLAN_B, bruno.email, bruno.accountId, brunoProject, ADMIN_EMAIL]) {
      expect(everything).not.toContain(absent);
    }
    expect(everything).not.toMatch(/\$argon2|\$scrypt|\$2[aby]\$|BEGIN [A-Z ]*PRIVATE KEY/);
    expect([...entries.keys()].filter((name) => /^(repositor|telemetr)/i.test(name) && !manifest.categories.some(({ file }) => file === name))).toEqual([]);
    expect(manifest.categories.map(({ id }) => id).filter((id) => /telemetr/i.test(id))).toEqual(['telemetry_decisions']);
  }, 1_800_000);

  it('un solo export attivo per account, seguito da ricevuta, SSE ripresa e snapshot; senza email resta la notifica; il link scade a sette giorni', async () => {
    // Only the export and the clock matter here: no project is needed, every category reports its progress even when it is empty.
    await start({});
    const ada = await enrol('f22-ada@example.test', 'f22ada');
    const bruno = await enrol('f22-bruno@example.test', 'f22bruno');
    expect((await command('save_return_plan', { commandId: newCommandId(), text: RETURN_PLAN_A }, ada.jar)).status).toBeLessThan(300);

    // Two requests at once: one export, the other told which one is active; a retry of the same command is the same receipt.
    const commandId = newCommandId();
    const [first, second] = await Promise.all([requestExport(ada, commandId), requestExport(ada)]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([202, 409]);
    const accepted = (first.status === 202 ? first : second);
    const refused = (first.status === 202 ? second : first);
    const receipt = await accepted.json() as Receipt;
    expect(await refused.json()).toMatchObject({ error: 'export_already_active', exportId: receipt.exportId });
    if (accepted === first) expect(await (await requestExport(ada, commandId)).json()).toEqual(receipt);
    // Another account's export is its own, at the same time.
    const brunoRequest = await requestExport(bruno);
    expect(brunoRequest.status).toBe(202);
    expect(((await brunoRequest.json()) as Receipt).exportId).not.toBe(receipt.exportId);

    // The SSE from the receipt's cursor: progress in order, then completion; the snapshot agrees.
    const events = await readEvents(ada.jar, receipt.cursor, (received) => received.some(({ type }) => type === 'data_export_completed'));
    const progress = events.filter(({ type }) => type === 'data_export_progress');
    expect(progress.length).toBeGreaterThan(0);
    for (const event of progress) expect(event.data).toMatchObject({ exportId: receipt.exportId, done: expect.any(Number), total: expect.any(Number) });
    const done = progress.map(({ data }) => data.done as number);
    expect(done).toEqual([...done].sort((left, right) => left - right));
    const completion = events.find(({ type }) => type === 'data_export_completed')!;
    expect(completion.data).toMatchObject({ exportId: receipt.exportId });
    const view = await completedExport(ada);
    expect(view).toMatchObject({ exportId: receipt.exportId, expiresAt: completion.data.expiresAt });
    expect(view.progress.done).toBe(view.progress.total);
    // Resuming after the last event: nothing is replayed twice.
    const resumed = await readEvents(ada.jar, completion.id, () => false, 3_000);
    expect(resumed.filter(({ data }) => data.exportId === receipt.exportId)).toEqual([]);
    // Without email, the app still says it.
    expect(await getJson<{ kind: string; exportId: string }[]>('/api/account/notifications', ada.jar)).toContainEqual(expect.objectContaining({ kind: 'data_export_ready', exportId: view.exportId }));
    expect(await getJson<{ kind: string; exportId: string }[]>('/api/account/notifications', bruno.jar)).not.toContainEqual(expect.objectContaining({ exportId: view.exportId }));

    // Seven days from completion: still there one minute before, gone one minute after; a new export is then allowed.
    const completedAt = Date.parse(view.completedAt!);
    await travelTo(completedAt + 7 * DAY - 60_000);
    expect((await download(view.downloadUrl!, ada.jar)).status).toBe(200);
    const archiveFile = join(environment!.exportDirectory, `${view.exportId}.zip`);
    expect(existsSync(archiveFile)).toBe(true);
    await travelTo(completedAt + 7 * DAY + 60_000);
    await expect.poll(async () => (await getJson<ExportView>('/api/account/data-export', ada.jar)).status, { timeout: 60_000 }).toBe('expired');
    // The file itself is erased from the disk, not only refused.
    await expect.poll(() => existsSync(archiveFile), { timeout: 60_000 }).toBe(false);
    expect(await getJson<ExportView>('/api/account/data-export', ada.jar)).toMatchObject({ exportId: view.exportId, downloadUrl: null });
    expect((await download(view.downloadUrl!, ada.jar)).status).toBe(410);
    const again = await requestExport(ada);
    expect(again.status).toBe(202);
    expect(((await again.json()) as Receipt).exportId).not.toBe(view.exportId);
  }, 1_200_000);
});
