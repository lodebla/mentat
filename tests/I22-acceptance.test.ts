// File: tests/I22-acceptance.test.ts
// Reali (integration/mvp):
// - lettura personale GET /api/projects/:id/progress-reading?from=&to= (I03, con `retention` I07, `velocity` I08, `reviews` I18);
// - vista tester: GET /api/projects/:id/tester/elo (`originalPrediction`, `prediction.policyVersion`, `ratingBefore/After`, `delta`, `state`),
//   tester/memory (`targets[].snapshots`), tester/operations (`jobs`, `turns`, `administrations[].cycles`),
//   tester/trace?sessionId= (I21: `expired`, `turns[].steps[]` con `kind` 'prompt' | 'tool_call' | 'raw_output');
// - GET /api/projects/:id/memory?atSeq=;
// - export F22 (`data/<categoria>.json`: evidences, concessions, review_plans, memory_snapshots, elo_history);
// - GET /api/telemetry/sent (`sent[].copyId`);
// - il worker applica la scadenza tecnica all'avvio (`applyTechnicalRetention`); `mentat retention apply` stampa `{"expiredAttempts":n}`.
// Ipotesi in prova:
// - la vista operazioni dichiara per ogni lavoro, turno e ciclo di valutazione se i dettagli tecnici sono disponibili:
//   `technicalDetails: 'available' | 'expired'`;
// - la lettura personale, a periodo esplicito e chiuso da oltre 30 giorni, dipende solo da periodo e fatti, non dall'istante della richiesta;
// - l'unico lavoro aperto osservabile da fuori è un ciclo di valutazione rimasto in coda col worker fermo. Ne verifico che i dettagli tecnici
//   restino disponibili finché non sono trascorsi 90 giorni dalla sua conclusione, non dalla sua apertura.
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

type Account = { email: string; cookie: string; client: MentatClient; accountId: string };
type Category = { records: Record<string, unknown>[] };
type Trace = { expired: boolean; turns: { turnId: string; steps: { kind: string }[] }[] };
type Details = { technicalDetails?: string };
type Operations = {
  jobs: (Details & { workId: string; type: string; finishedAt: string | null })[];
  turns: (Details & { turnId: string; completedAt: string | null })[];
  administrations: { exerciseId: string; cycles: (Details & { cycleId: string })[] }[];
};

const PASSWORD = 'a-long-i22-password';
const SECRET_KEY = 'sk-i22-secret-key-0000';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DAY0 = Date.parse('2026-03-02T08:00:00.000Z');
const PERIOD = `from=${new Date(DAY0 - HOUR).toISOString()}&to=${new Date(DAY0 + 10 * DAY).toISOString()}`;
const ANSWER = 'Con la chiave del cliente, una sola per ordine.';
const PEDAGOGICAL = ['evidences', 'concessions', 'review_plans', 'memory_snapshots', 'elo_history'];
const performanceId = crypto.randomUUID();

let nowMs = DAY0;
let environment: TestEnvironment;
let providerUrl = '';
let collectorOrigin = '';
const collected: string[] = [];
const admin: Account = { email: 'i22-admin@example.test', cookie: '', client: undefined as unknown as MentatClient, accountId: '' };
const ada: Account = { email: 'i22-ada@example.test', cookie: '', client: undefined as unknown as MentatClient, accountId: '' };
let projectId = '';
let sessionId = '';

function streamCall(response: ServerResponse, model: string, name: string, args: unknown): void {
  const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'i22', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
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
      streamCall(response, input.model, 'ask', { conceptId: 'joins', intent: 'Ragionare', presentation: { message: 'Come colleghi le due tabelle?' }, response: { kind: 'free_text' } });
    } else if (input.model === 'reviewer') {
      streamCall(response, input.model, tool, { criteria: [{ id: 'c1', met: true, quote: 'chiave del cliente' }, { id: 'c2', met: true, quote: 'una sola' }], misconceptions: [], flags: [] });
    } else if (tool === 'propose_roadmap') {
      streamCall(response, input.model, tool, {
        version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Usare una LEFT JOIN', requiredLevel: 2 }, { id: 't2', conceptId: 'joins', revision: '1', statement: 'Spiegare la chiave esterna', requiredLevel: 2 }],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      });
    } else if (tool === 'submit_exercise_draft') {
      const preparation = JSON.parse(text) as { itemId: string; targetId?: string };
      const common = { itemId: preparation.itemId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, estimatedDurationSeconds: 60, version: 1, status: 'draft' };
      streamCall(response, input.model, tool, { item: preparation.targetId === 't2'
        ? { ...common, knowledgeTarget: 't2', type: 'open_short', prompt: 'Perché un ordine ha un solo cliente?', referenceAnswer: 'Per la chiave esterna.',
          evaluation: { criteria: [{ id: 'c1', text: 'Parla della chiave del cliente', measurement: 'recall' }, { id: 'c2', text: 'Dice che il cliente è uno solo', measurement: 'recall' }] } }
        : { ...common, knowledgeTarget: 't1', type: 'completion', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?', ordered: true,
          spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }] } });
    } else if (tool === 'submit_exercise_decision') {
      streamCall(response, input.model, tool, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(text) as { draft?: object }).draft });
    } else if (tool === 'submit_solver_feedback') {
      streamCall(response, input.model, tool, { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
    } else {
      response.writeHead(500).end();
    }
  });
});

const collector = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => { collected.push(body); response.writeHead(200, { 'content-type': 'application/json' }).end('{}'); });
});

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

function connect(account: Account): void {
  account.client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (account.cookie) headers.set('cookie', account.cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) account.cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
}

async function login(account: Account): Promise<void> {
  account.cookie = '';
  connect(account);
  await account.client.login({ identifier: account.email, password: PASSWORD });
}

async function travelTo(instant: number): Promise<void> {
  nowMs = instant;
  await environment.restart();
  for (const account of [admin, ada]) await login(account);
}

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(`${environment.baseUrl}${path}`, { headers: { cookie: ada.cookie } });
  expect(response.status, path).toBe(200);
  return await response.json() as T;
}

/** The personal reading of the fixed period, without `calculatedAt`, the instant of the request. */
const reading = async () => Object.fromEntries(Object.entries(await getJson<Record<string, unknown>>(`/api/projects/${projectId}/progress-reading?${PERIOD}`))
  .filter(([key]) => key !== 'calculatedAt'));
/** Without what the reading declares current rather than of the period: mastery and FSRS estimate now, which later evidence moves. */
const ofPeriod = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'currentMastery' && key !== 'fsrs'));
const trace = () => getJson<Trace>(`/api/projects/${projectId}/tester/trace?sessionId=${sessionId}`);
const operations = () => getJson<Operations>(`/api/projects/${projectId}/tester/operations`);
const lastSeq = async () => Math.max(0, ...((await ada.client.getProjectEventHistory(projectId, undefined, 1)).events as unknown as { seq: number }[]).map(({ seq }) => seq));
/** What the tester memory view keeps of the past, without what depends on today (status, plan of the day). */
const memoryHistory = async () => (await ada.client.getTesterMemory(projectId)).targets.map(({ targetId, targetRevision, snapshots }) => ({ targetId, targetRevision, snapshots }));

/** A ZIP read with nothing but the format (F22). */
function readZip(archive: Buffer): Map<string, Buffer> {
  let end = archive.length - 22;
  while (end >= 0 && archive.readUInt32LE(end) !== 0x06054b50) end -= 1;
  const entries = new Map<string, Buffer>();
  const count = archive.readUInt16LE(end + 10);
  let offset = archive.readUInt32LE(end + 16);
  for (let index = 0; index < count; index += 1) {
    const method = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const localOffset = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const start = localOffset + 30 + archive.readUInt16LE(localOffset + 26) + archive.readUInt16LE(localOffset + 28);
    const data = archive.subarray(start, start + compressedSize);
    entries.set(name, method === 0 ? Buffer.from(data) : inflateRawSync(data));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

async function exportData(): Promise<{ category: (id: string) => Category; all: string }> {
  await ada.client.requestDataExport({ commandId: newCommandId() });
  await expect.poll(async () => (await ada.client.getDataExport())?.status, { timeout: 120_000 }).toBe('completed');
  const response = await fetch(`${environment.baseUrl}${(await ada.client.getDataExport())!.downloadUrl!}`, { headers: { cookie: ada.cookie } });
  expect(response.status).toBe(200);
  const entries = readZip(Buffer.from(await response.arrayBuffer()));
  return {
    category: (id) => JSON.parse(entries.get(`data/${id}.json`)!.toString('utf8')) as Category,
    all: [...entries].map(([, buffer]) => buffer.toString('utf8')).join('\n'),
  };
}

async function answer(exerciseId: string, kind: 'completion' | 'open_short', wait: 'evaluated' | 'submitted' = 'evaluated'): Promise<void> {
  await expect.poll(async () => (await ada.client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
  const response = kind === 'completion' ? { type: 'completion' as const, answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } : { type: 'open_short' as const, text: ANSWER };
  await ada.client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response } });
  await expect.poll(async () => (await ada.client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await ada.client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
  if (wait === 'evaluated') await expect.poll(async () => (await ada.client.getExercise(projectId, exerciseId)).phase, { timeout: 90_000 }).toBe('evaluated');
}

async function say(text: string): Promise<void> {
  const before = (await ada.client.getProject(projectId)).conversation?.entries.length ?? 0;
  const version = (await ada.client.getProject(projectId)).focus.activationVersion;
  await ada.client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text });
  await expect.poll(async () => {
    const conversation = (await ada.client.getProject(projectId)).conversation;
    return (conversation?.entries.length ?? 0) > before + 1 ? conversation?.status : 'waiting';
  }, { timeout: 60_000 }).toBe('idle');
}

describe('I22 acceptance: lo storico pedagogico resta intatto oltre la scadenza dei log tecnici', () => {
  // Facts taken at day 60, when the technical logs of day 0 are still there and every window of the period is closed.
  let readingBefore: Record<string, unknown>;
  let eloBefore: Awaited<ReturnType<MentatClient['getTesterElo']>>;
  let memoryBefore: Awaited<ReturnType<typeof memoryHistory>>;
  let memoryAtSeqBefore: unknown;
  let seqBefore = 0;
  let opsBefore: Operations;
  let exportBefore: { category: (id: string) => Category; all: string };
  let sentCopies: string[] = [];
  let openExerciseId = '';

  beforeAll(async () => {
    providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
    collectorOrigin = `http://127.0.0.1:${await listen(collector)}`;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => new Date(nowMs) }, telemetryDestination: collectorOrigin,
      limits: { contentTelemetryIntervalSeconds: 1 } });
    connect(admin);
    await admin.client.bootstrap({ code: await createBootstrapCode(environment), email: admin.email, password: PASSWORD, birthYear: 1980 });
    await admin.client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: true } });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_api_key', '--provider', 'openai-compatible', '--secret-stdin'], `${SECRET_KEY}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    const apiKeyCredentialId = credentials.find(({ kind }) => kind === 'provider_api_key')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
      await admin.client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', model, endpointCredentialId, parameters: {},
        ...(role === 'tutor' ? { accessMode: 'api_key' as const, apiKeyCredentialId } : { accessMode: 'local' as const, apiKeyCredentialId: null }) });
    }
    // Ada is a real learner: content telemetry on, the tester view enabled by the administrator and switched on by her.
    ada.accountId = (await admin.client.createAccount({ email: ada.email, password: PASSWORD, birthYear: 1994 })).accountId;
    await login(ada);
    for (const disclosure of await ada.client.getProviderDisclosures()) await ada.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    await ada.client.saveTelemetryPreferences({ account: { quality: false, content: true } });
    await admin.client.updateAccount(ada.accountId, { testerViewEnabled: true });
    await ada.client.setTesterView({ active: true });
  }, 420_000);

  afterAll(async () => {
    await environment?.close();
    provider.close();
    collector.close();
  });

  // Polls cannot run in a hook (ESLint): the project, the history of day 0 and its readings at day 60 are prepared by a first test; each of the next two
  // tests then starts from its own day, so either can fail without the other.
  it('prepara: progetto, storico del giorno 0 e letture del giorno 60', async () => {
    ({ projectId } = await ada.client.createProject({ commandId: newCommandId(), topic: 'Join', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } }));
    await expect.poll(async () => (await ada.client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
    await ada.client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await ada.client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await ada.client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await ada.client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await ada.client.getProject(projectId)).roadmap!.version! });
    const preparations: Awaited<ReturnType<MentatClient['prepareExercise']>>[] = [];
    for (const targetId of ['t1', 't2', 't2']) preparations.push(await ada.client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 }));
    await expect.poll(async () => {
      const snapshot = await ada.client.getProject(projectId);
      return preparations.every(({ workId }) => snapshot.exercisePreparations?.find((entry) => entry.workId === workId)?.status === 'admitted');
    }, { timeout: 180_000 }).toBe(true);
    sessionId = (await ada.client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
    // Level 1 already passed on both targets: the code asks the study exercises at level 2, the recall items memory and Elo follow.
    for (const targetId of ['t1', 't2']) await seedStudyPass(environment.databaseUrl, { projectId, targetId, at: new Date(nowMs) });

    // Day 0: Tutor turns (trace with prompt, tool call and raw output), one completion and one open answer (Elo and memory).
    await say('Come unisco ordini e clienti?');
    await answer(await administeredExerciseId(ada.client, projectId, { commandId: newCommandId(), targetId: 't1' }), 'completion');
    openExerciseId = await administeredExerciseId(ada.client, projectId, { commandId: newCommandId(), targetId: 't2' });
    await answer(openExerciseId, 'open_short');
    // A content copy really sent, to check that it does not end up in the export.
    // IPOTESI: con i consensi accesi, il progetto produce una copia dei Contenuti inviata entro un minuto.
    await expect.poll(async () => (await ada.client.getTelemetrySent()).sent.length, { timeout: 120_000 }).toBeGreaterThan(0);
    sentCopies = (await ada.client.getTelemetrySent()).sent.map(({ copyId }) => copyId).filter((copyId): copyId is string => typeof copyId === 'string');
    // Day 2: the review plan of that day, with its reasons.
    await travelTo(DAY0 + 2 * DAY);
    await ada.client.getReviewPlan();

    // Day 60: every product reading of the period, while the technical logs of day 0 are still available.
    await travelTo(DAY0 + 60 * DAY);
    const traceBefore = await trace();
    expect(traceBefore.expired).toBe(false);
    expect(traceBefore.turns.length).toBeGreaterThan(0);
    // IPOTESI: un turno con chiamata a strumento registra almeno i passi `prompt` e `tool_call` (forma I21).
    expect(traceBefore.turns.flatMap(({ steps }) => steps.map(({ kind }) => kind))).toEqual(expect.arrayContaining(['prompt', 'tool_call']));
    opsBefore = await operations();
    // IPOTESI: `technicalDetails` per lavoro, turno e ciclo.
    expect(opsBefore.turns.length).toBeGreaterThan(0);
    for (const turn of opsBefore.turns) expect(turn.technicalDetails).toBe('available');
    readingBefore = await reading();
    eloBefore = await ada.client.getTesterElo(projectId);
    // IPOTESI: il Tutor non somministra altri esercizi oltre ai due del test.
    expect(eloBefore.administrations.length).toBe(2);
    for (const administration of eloBefore.administrations) {
      expect(administration.state).toBe('applied');
      expect(typeof administration.originalPrediction).toBe('number');
      expect(typeof administration.ratingBefore).toBe('number');
      expect(typeof administration.ratingAfter).toBe('number');
    }
    memoryBefore = await memoryHistory();
    expect(memoryBefore.flatMap(({ snapshots }) => snapshots).length).toBeGreaterThan(0);
    seqBefore = await lastSeq();
    memoryAtSeqBefore = await getJson(`/api/projects/${projectId}/memory?atSeq=${seqBefore}`);
    exportBefore = await exportData();
    for (const id of PEDAGOGICAL) expect(exportBefore.category(id).records.length, id).toBeGreaterThan(0);
  }, 900_000);

  it('oltre 90 giorni la scadenza tecnica toglie tracce e registro, non evidenze, concessioni, piani, istantanee, Elo e metriche', async () => {
    // Day 91 and one hour: API and worker restart under the injected clock; the worker applies the expiry at start.
    await travelTo(DAY0 + 91 * DAY + HOUR);
    await expect.poll(async () => (await trace()).expired, { timeout: 120_000 }).toBe(true);
    // The worker had already applied it: a second pass finds nothing left (the CLI reads the same injected clock).
    // IPOTESI: il worker ha già applicato la scadenza all'avvio, quindi una seconda passata non trova più nulla.
    expect(JSON.parse(await environment.runCli(['retention', 'apply']))).toEqual({ expiredAttempts: 0 });

    // Expired technical parts are declared unavailable, not presented as never existed nor still readable.
    const traceAfter = await trace();
    expect(traceAfter.expired).toBe(true);
    expect(traceAfter.turns.flatMap(({ steps }) => steps).filter(({ kind }) => kind === 'raw_output' || kind === 'prompt')).toEqual([]);
    const opsAfter = await operations();
    // IPOTESI: i turni restano elencati (misure) con i dettagli dichiarati scaduti.
    expect(opsAfter.turns.map(({ turnId }) => turnId)).toEqual(expect.arrayContaining(opsBefore.turns.map(({ turnId }) => turnId)));
    for (const turn of opsAfter.turns.filter(({ turnId }) => opsBefore.turns.some((before) => before.turnId === turnId))) expect(turn.technicalDetails).toBe('expired');
    // IPOTESI: anche i lavori conclusi il primo giorno risultano con dettagli scaduti; quelli senza invocazioni non hanno mai avuto un registro (`none`).
    const dayZeroJobs = opsAfter.jobs.filter(({ finishedAt }) => finishedAt !== null && Date.parse(finishedAt) < DAY0 + DAY);
    for (const job of dayZeroJobs) expect(['expired', 'none'], job.type).toContain(job.technicalDetails);
    expect(dayZeroJobs.some(({ technicalDetails }) => technicalDetails === 'expired')).toBe(true);

    // Same period, same pedagogical facts: the metrics do not move.
    // IPOTESI: la lettura a periodo esplicito chiuso non dipende dall'istante della richiesta.
    expect(await reading()).toEqual(readingBefore);
    // Original prediction, update data and policy for the Elo reconstruction: still readable, unchanged.
    expect(await ada.client.getTesterElo(projectId)).toEqual(eloBefore);
    // FSRS history and memory snapshots: still readable.
    expect(await memoryHistory()).toEqual(memoryBefore);
    expect(await getJson(`/api/projects/${projectId}/memory?atSeq=${seqBefore}`)).toEqual(memoryAtSeqBefore);

    // Export: the pedagogical history, unchanged, with the Elo predictions and the policy; never the telemetry copies.
    const exportAfter = await exportData();
    for (const id of PEDAGOGICAL) expect(exportAfter.category(id).records, id).toEqual(expect.arrayContaining(exportBefore.category(id).records));
    const eloHistory = JSON.stringify(exportAfter.category('elo_history').records);
    for (const administration of eloBefore.administrations) {
      expect(eloHistory).toContain(administration.prediction.predictionId);
      expect(eloHistory).toContain(administration.prediction.policyVersion);
    }
    expect(JSON.stringify(exportAfter.category('memory_snapshots').records)).toContain(memoryBefore.flatMap(({ snapshots }) => snapshots)[0]!.eventId);
    expect(sentCopies.length).toBeGreaterThan(0);
    for (const copyId of sentCopies) expect(exportAfter.all).not.toContain(copyId);
  }, 900_000);

  it('un lavoro aperto non perde in anticipo i dettagli tecnici; la loro scadenza non cambia i risultati applicati', async () => {
    // Day 91 (its own restart, whatever the first test did): an open answer evaluated by the Reviewer, queued with the worker stopped. The job stays open
    // for more than 90 days.
    await travelTo(DAY0 + 91 * DAY + 2 * HOUR);
    await environment.stopWorkersGracefully();
    // The third prepared item was admitted on day 0: it is administered without the (stopped) worker.
    const exerciseId = await administeredExerciseId(ada.client, projectId, { commandId: newCommandId(), targetId: 't2' });
    await answer(exerciseId, 'open_short', 'submitted');
    expect((await ada.client.getExercise(projectId, exerciseId)).phase).not.toBe('evaluated');

    // Day 182: the worker restarts and applies the expiry first. Then it evaluates the old answer.
    await travelTo(DAY0 + 182 * DAY);
    await expect.poll(async () => (await ada.client.getExercise(projectId, exerciseId)).phase, { timeout: 120_000 }).toBe('evaluated');
    const cycles = () => operations().then((view) => view.administrations.find((entry) => entry.exerciseId === exerciseId)?.cycles ?? []);
    const opened = await cycles();
    expect(opened.length).toBeGreaterThan(0);
    // Concluded now: its technical details are there, although the job was opened more than 90 days ago. IPOTESI: `technicalDetails`.
    for (const cycle of opened) expect(cycle.technicalDetails).toBe('available');
    const applied = (await ada.client.getTesterElo(projectId)).administrations.find((entry) => entry.exerciseId === exerciseId)!;
    expect(applied.state).toBe('applied');
    const memoryApplied = await memoryHistory();
    const readingApplied = await reading();
    const evidencesApplied = (await exportData()).category('evidences').records.filter((record) => JSON.stringify(record).includes(exerciseId));
    expect(evidencesApplied.length).toBeGreaterThan(0);

    // Day 273: the job's technical details expire in their turn; the results already applied do not change.
    await travelTo(DAY0 + 273 * DAY);
    await expect.poll(async () => (await cycles()).every(({ technicalDetails }) => technicalDetails === 'expired'), { timeout: 120_000 }).toBe(true);
    expect((await ada.client.getTesterElo(projectId)).administrations.find((entry) => entry.exerciseId === exerciseId)).toEqual(applied);
    expect(await memoryHistory()).toEqual(memoryApplied);
    expect(await reading()).toEqual(readingApplied);
    expect((await exportData()).category('evidences').records.filter((record) => JSON.stringify(record).includes(exerciseId))).toEqual(evidencesApplied);
    expect((await ada.client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');
    // The facts of the first period are still the same as on day 60; only the current mastery and FSRS estimate follow the evidence of day 182.
    expect(ofPeriod(await reading())).toEqual(ofPeriod(readingBefore));
    expect((await ada.client.getTesterElo(projectId)).administrations.filter(({ exerciseId: id }) => id !== exerciseId)).toEqual(eloBefore.administrations);
  }, 900_000);

  it('una contestazione in attesa di revisione umana, alla scadenza della sua copia Contenuti, dice perché ne esce e non cambia il resto', async () => {
    type Contestation = { referenceStatus?: string; referenceStatusReason?: string };
    const contestation = async (): Promise<Contestation | undefined> => {
      const view = await ada.client.getExercise(projectId, openExerciseId);
      return view.phase === 'evaluated' ? view.contestation : undefined;
    };
    const evidenceRecord = async () => (await exportData()).category('evidences').records.find((record) => record.exerciseId === openExerciseId);
    /** The exported evidence without the two fields of the reference queue. */
    const withoutStatus = (record: Record<string, unknown> | undefined) => ({ ...record, contestation: Object.fromEntries(Object.entries(Object(record?.contestation) as object)
      .filter(([key]) => key !== 'referenceStatus' && key !== 'referenceStatusReason')) });
    // Day 300 (its own day): Ada contests the open answer of day 0; with her Content consent its copy makes the case wait for a human.
    await travelTo(DAY0 + 300 * DAY);
    await ada.client.contestEvaluation(projectId, { commandId: newCommandId(), exerciseId: openExerciseId, reason: 'Il voto non riconosce la chiave' });
    await expect.poll(async () => (await contestation())?.referenceStatus, { timeout: 120_000 }).toBe('awaiting_human_review');
    expect((await contestation())?.referenceStatusReason).toBeUndefined();
    const evidenceBefore = await evidenceRecord();
    expect(evidenceBefore?.contestation).toMatchObject({ referenceStatus: 'awaiting_human_review' });
    const readingContested = await reading();
    const eloContested = await ada.client.getTesterElo(projectId);
    const memoryContested = await memoryHistory();

    // Day 391: the copy expired with the telemetry. The case leaves the queue saying why, not as a decision; nothing else moves.
    await travelTo(DAY0 + 391 * DAY + HOUR);
    await expect.poll(async () => (await contestation())?.referenceStatusReason, { timeout: 120_000 }).toBe('copy_expired');
    expect((await contestation())?.referenceStatus).toBe('excluded');
    const evidenceAfter = await evidenceRecord();
    expect(evidenceAfter?.contestation).toMatchObject({ referenceStatus: 'excluded', referenceStatusReason: 'copy_expired' });
    expect(withoutStatus(evidenceAfter)).toEqual(withoutStatus(evidenceBefore));
    expect(await reading()).toEqual(readingContested);
    expect(await ada.client.getTesterElo(projectId)).toEqual(eloContested);
    expect(await memoryHistory()).toEqual(memoryContested);
  }, 900_000);
});
