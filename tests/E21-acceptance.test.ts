// File: tests/E21-acceptance.test.ts
// E21: readable pool diagnostics, flags that retire nothing, QA checks through public surfaces only.
//
// Reali (integration/mvp):
// - diagnostica del pool I05: GET /api/projects/:id/tester/pool-diagnostics
//   (`thresholds { calibrated:false, minEvidence:3, minGapPoints:50, minRequestedOpenings:2 }`, `items[]` con `band`, `status`, `signal`,
//   `activeEvidenceIds`, `clarifications`, `replacedByItemId`; `failedReplacements`);
// - `retireExerciseItem({ itemId, note })`; `askExerciseClarification`; tester/selections (`selections[].steps`);
// - tester/elo (`shownAt`, `originalPrediction`, `prediction.predictedAt`, `policyVersion`, `ratingBefore/After`, `delta`, `eloScore`, `state`,
//   `predictionUsedForUpdate`); tester/operations (`jobs`, `administrations[].cycles`); costi I09 GET /api/projects/:id/costs;
// - simulazioni I21: POST /api/commands/simulate_provider_outcome (solo account di prova; altrimenti 403 `simulation_not_allowed`),
//   esercizio in fase `error` senza evidenza, `retryExerciseEvaluation`;
// - SSE /api/projects/:id/events?after=&protocol=1; export F22; `request_telemetry_deletion` (I16).
// Ipotesi (adattare senza indebolire i comportamenti verificati):
// - `administerExercise` sceglie l'item col codice e registra la scelta nella vista tester/selections;
// - un item con un solo learner può tornare più volte nella stessa fascia finché il pool è piccolo, così raggiunge 3 evidenze;
// - il chiarimento su un esercizio a scelta multipla è ammesso e conteggiato su `clarifications`;
// - nessuna nuova API di test: l'agente QA usa solo superfici pubbliche già esistenti.
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

type Account = { email: string; cookie: string; client: MentatClient; accountId: string; isTest: boolean };

const PASSWORD = 'a-long-e21-password';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DAY0 = Date.parse('2026-04-06T08:00:00.000Z');
const OPEN_ANSWER = 'E21-RISPOSTA-APERTA: con la chiave del cliente, una sola.';
const CODE_ANSWER = 'SELECT e21_marker FROM ordini o LEFT JOIN clienti c ON c.id = o.cliente_id';
const TRAP_PROMPT = 'E21-TRAPPOLA: quale join esclude le righe senza corrispondenza?';
const performanceId = crypto.randomUUID();

let nowMs = DAY0;
let environment: TestEnvironment;
let providerUrl = '';
let collectorOrigin = '';
const collected: string[] = [];
const t1Drafts: string[] = [];
const account = (email: string, isTest: boolean): Account => ({ email, cookie: '', client: undefined as unknown as MentatClient, accountId: '', isTest });
const admin = account('e21-admin@example.test', false);
const ada = account('e21-ada@example.test', true);
const bruno = account('e21-bruno@example.test', false);

function streamCall(response: ServerResponse, model: string, name: string, args: unknown): void {
  const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'e21', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, null));
  response.write(chunk({}, 'tool_calls'));
  response.end('data: [DONE]\n\n');
}

/**
 * Items of «t1» at level 2 (the level the study stays at once the level 1 pass is recorded, the required one): completions without
 * options. The first draft is the trap, a medium-band item whose accepted answer is not the one the learner always gives. The second is
 * the only «hard» item, with no peer in its band. All others are ordinary medium-band items; level 1 items are ordinary multiple choices.
 * Items of «t2» at level 2 are open answers, graded by the Reviewer.
 */
function draftFor(preparation: { itemId: string; targetId?: string; level?: number }): object {
  const base = { itemId: preparation.itemId, targetRevision: '1', memoryMeasurement: 'none', estimatedDurationSeconds: 45, version: 1, status: 'draft' };
  if (preparation.targetId === 't2') {
    return { ...base, knowledgeTarget: 't2', level: 2, difficultyBand: 'intermediate', memoryMeasurement: 'recall', type: 'open_short', prompt: 'Perché un ordine ha un solo cliente?',
      referenceAnswer: 'Per la chiave esterna.', evaluation: { criteria: [{ id: 'c1', text: 'Parla della chiave del cliente', measurement: 'recall' }, { id: 'c2', text: 'Dice che il cliente è uno solo', measurement: 'recall' }] } };
  }
  const knowledgeTarget = preparation.targetId ?? 't1';
  const level = preparation.level ?? 1;
  const prompt = `Quale join conserva le righe senza corrispondenza a sinistra? (${preparation.itemId})`;
  if (level === 1) {
    return { ...base, knowledgeTarget, level, difficultyBand: 'intermediate', type: 'multiple_choice', prompt,
      options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }] };
  }
  const trapped = knowledgeTarget === 't1';
  if (trapped && !t1Drafts.includes(preparation.itemId)) t1Drafts.push(preparation.itemId);
  const index = trapped ? t1Drafts.indexOf(preparation.itemId) : -1;
  const trap = index === 0;
  return {
    ...base, knowledgeTarget, level, difficultyBand: index === 1 ? 'hard' : 'intermediate', type: 'completion', prompt: trap ? TRAP_PROMPT : prompt, ordered: true,
    spaces: [{ id: 's1', acceptedAnswers: [trap ? 'INNER JOIN' : 'LEFT JOIN'] }],
  };
}

/** The answer the learner always gives: option «o1» of a multiple choice, «LEFT JOIN» in a completion. */
async function leftJoin(owner: Account, projectId: string, exerciseId: string) {
  return (await owner.client.getExercise(projectId, exerciseId)).item?.type === 'multiple_choice'
    ? { type: 'multiple_choice' as const, selectedOptionIds: ['o1'] }
    : { type: 'completion' as const, answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] };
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
      streamCall(response, input.model, 'explain', { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'La domanda chiede quale join usare.' } });
    } else if (input.model === 'reviewer') {
      streamCall(response, input.model, tool, { criteria: [{ id: 'c1', met: true, quote: 'chiave del cliente' }, { id: 'c2', met: true, quote: 'una sola' }], misconceptions: [], flags: [] });
    } else if (tool === 'propose_roadmap') {
      streamCall(response, input.model, tool, {
        version: '1',
        concepts: [
          { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
          { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
          { id: 'window', title: 'Funzioni finestra', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
        ],
        targets: [
          { id: 't1', conceptId: 'joins', revision: '1', statement: 'Scegliere una join', requiredLevel: 2 },
          { id: 't2', conceptId: 'joins', revision: '1', statement: 'Spiegare la chiave esterna', requiredLevel: 2 },
          { id: 't3', conceptId: 'subquery', revision: '1', statement: 'Scrivere una subquery', requiredLevel: 2 },
          { id: 't4', conceptId: 'window', revision: '1', statement: 'Usare una funzione finestra', requiredLevel: 2 },
        ],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery', 'window'] }],
      });
    } else if (tool === 'submit_exercise_draft') {
      streamCall(response, input.model, tool, { item: draftFor(JSON.parse(text) as { itemId: string; targetId?: string; level?: number }) });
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

/** The web port changes at every restart: the client keeps its identity (tests hold it) and each request goes to the current address. */
const CLIENT_BASE = 'http://e21.invalid';
function connect(target: Account): void {
  target.client = new MentatClient({ baseUrl: CLIENT_BASE, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (target.cookie) headers.set('cookie', target.cookie);
    const response = await fetch(String(input).replace(CLIENT_BASE, environment.baseUrl!), { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) target.cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
}

async function login(target: Account): Promise<void> {
  target.cookie = '';
  if (!target.client) connect(target);
  await target.client.login({ identifier: target.email, password: PASSWORD });
}

async function travelTo(instant: number): Promise<void> {
  nowMs = instant;
  await environment.restart();
  for (const target of [admin, ada, bruno]) await login(target);
}

const raw = (owner: Account, path: string, init: RequestInit = {}) => fetch(`${environment.baseUrl}${path}`, { ...init, headers: { ...(init.headers ?? {}), cookie: owner.cookie } });
const simulate = (owner: Account, projectId: string, role: 'tutor' | 'reviewer', outcome: 'provider_failure' | 'timeout' | 'quota_exhausted') =>
  raw(owner, '/api/commands/simulate_provider_outcome', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), projectId, role, outcome }) });

/** Reads the project's event stream from `after` until `done` or the timeout; returns the events with their data. */
async function events(owner: Account, projectId: string, after: number, done: (names: string[]) => boolean, timeoutMs = 90_000): Promise<{ names: string[]; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const names: string[] = [];
  let text = '';
  try {
    const response = await raw(owner, `/api/projects/${projectId}/events?after=${after}&protocol=1`, { signal: controller.signal });
    const decoder = new TextDecoder();
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      const piece = decoder.decode(chunk, { stream: true });
      text += piece;
      for (const match of piece.matchAll(/^event:\s*(.+)$/gm)) names.push(match[1]!.trim());
      if (done(names)) break;
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return { names, text };
}

async function project(owner: Account, topic: string, preparations: { targetId: string; level: 1 | 2 }[]): Promise<string> {
  const { client } = owner;
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version! });
  const receipts: AcceptedReceipt[] = [];
  for (const preparation of preparations) receipts.push(await client.prepareExercise(projectId, { commandId: newCommandId(), ...preparation }));
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    return receipts.every(({ workId }) => snapshot.exercisePreparations?.find((entry) => entry.workId === workId)?.status === 'admitted');
  }, { timeout: 240_000 }).toBe(true);
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  return projectId;
}

/**
 * One administration chosen by the code, answered «LEFT JOIN»; returns the item and outcome. The test clock is fixed while the services
 * run (read at start), and the selection rotates by the instant of the last answer: a frozen clock ties every item and breaks the tie by
 * id. So each administration happens one minute after the previous one, as a learner's would. The sessions are rows with a far expiry:
 * one minute later they still hold, and nobody logs in again.
 */
async function administerChoice(owner: Account, projectId: string): Promise<{ exerciseId: string; itemId: string; outcome: string }> {
  nowMs += 60_000;
  await environment.restart();
  const { client } = owner;
  const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: await leftJoin(owner, projectId, exerciseId) } });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 90_000 }).toBe('evaluated');
  const evaluated = await client.getExercise(projectId, exerciseId);
  if (evaluated.phase !== 'evaluated') throw new Error('not evaluated');
  return { exerciseId, itemId: evaluated.item!.itemId, outcome: evaluated.evidence.outcome };
}

async function openExercise(owner: Account, projectId: string): Promise<string> {
  // A valid level 1 pass of «t2»: its study exercise is an open question of level 2.
  await seedStudyPass(environment.databaseUrl, { projectId, targetId: 't2', at: new Date(nowMs) });
  // No ready item (e.g. its replacement is still being prepared): the worker administers the item when it is ready.
  const exerciseId = await administeredExerciseId(owner.client, projectId, { commandId: newCommandId(), targetId: 't2' });
  await expect.poll(async () => (await owner.client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
  return exerciseId;
}

async function submitOpen(owner: Account, projectId: string, exerciseId: string, text = OPEN_ANSWER): Promise<void> {
  await owner.client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text } } });
  await expect.poll(async () => (await owner.client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await owner.client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
}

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

async function exportOf(owner: Account): Promise<{ category: (id: string) => { records: Record<string, unknown>[] }; all: string }> {
  await owner.client.requestDataExport({ commandId: newCommandId() });
  await expect.poll(async () => (await owner.client.getDataExport())?.status, { timeout: 120_000 }).toBe('completed');
  const response = await raw(owner, (await owner.client.getDataExport())!.downloadUrl!);
  expect(response.status).toBe(200);
  const entries = readZip(Buffer.from(await response.arrayBuffer()));
  return {
    category: (id) => JSON.parse(entries.get(`data/${id}.json`)!.toString('utf8')) as { records: Record<string, unknown>[] },
    all: [...entries].map(([, buffer]) => buffer.toString('utf8')).join('\n'),
  };
}

const RESERVED = /passRateGap|requestedOpenings|originalPrediction|predictionUsedForUpdate|ratingBefore|activeEvidenceIds|"trace"|"signal"|solverFeedback|hidden_until_answer/;

describe('E21 acceptance: diagnostica leggibile, segnalazioni che non ritirano, verifica QA da superfici pubbliche', () => {
  let poolProject = '';
  let openProject = '';
  let brunoProject = '';
  let trapId = '';
  let hardId = '';
  let flaggedRead: Awaited<ReturnType<MentatClient['getTesterPoolDiagnostics']>>;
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
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await admin.client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const learner of [ada, bruno]) {
      learner.accountId = (await admin.client.createAccount({ email: learner.email, password: PASSWORD, birthYear: 1994, ...(learner.isTest ? { isTest: true } : {}) })).accountId;
      await login(learner);
      for (const disclosure of await learner.client.getProviderDisclosures()) await learner.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
      await learner.client.saveTelemetryPreferences({ account: { quality: false, content: !learner.isTest } });
      await admin.client.updateAccount(learner.accountId, { testerViewEnabled: true });
      await learner.client.setTesterView({ active: true });
    }
  }, 600_000);

  afterAll(async () => {
    await environment?.close();
    provider.close();
    collector.close();
  });

  // expect.poll cannot run in a hook (vitest skips the tests): the pool is prepared in a first test.
  it('prepara il pool del progetto con la trappola e l\'item difficile', async () => {
    poolProject = await project(ada, 'Pool', [{ targetId: 't1', level: 2 }, { targetId: 't1', level: 2 }, { targetId: 't1', level: 2 }, { targetId: 't1', level: 2 }]);
    // The level 1 pass of «t1» is recorded: every study exercise of «t1» is of level 2, the required one, where the trap and its peers are.
    await seedStudyPass(environment.databaseUrl, { projectId: poolProject, targetId: 't1', at: new Date(nowMs) });
    const items = (await ada.client.getTesterPoolDiagnostics(poolProject)).items.filter(({ targetId, level }) => targetId === 't1' && level === 2);
    trapId = t1Drafts[0]!;
    hardId = t1Drafts[1]!;
    expect(items.find(({ itemId }) => itemId === trapId)?.band).toBe('intermediate');
    expect(items.find(({ itemId }) => itemId === hardId)?.band).toBe('hard');
  }, 600_000);

  it('segnalazioni con soglie iniziali e numerosità, senza ritiro né cambio di scelta; diagnostica, Elo e costi leggibili', async () => {
    const { client } = ada;
    expect((await client.getTesterPoolDiagnostics(poolProject)).thresholds).toEqual({ calibrated: false, minEvidence: 3, minGapPoints: 50, minRequestedOpenings: 2 });

    // Elo: the prediction saved before the answer, read while the answer is pending and again after the update.
    const pendingId = await administeredExerciseId(client, poolProject, { commandId: newCommandId(), targetId: 't1' });
    await expect.poll(async () => (await client.getExercise(poolProject, pendingId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
    const pending = (await client.getTesterElo(poolProject)).administrations.find(({ exerciseId }) => exerciseId === pendingId)!;
    expect(pending.state).toBe('pending');
    // Preparation trace (spec «Traccia di preparazione»): before the answer, structure only; never the draft, the solver, the rationale or the final version.
    const pendingView = await client.getExercise(poolProject, pendingId);
    const pendingItem = pendingView.item!.itemId;
    const hiddenTrace = (await client.getTesterPreparations(poolProject)).preparations.find(({ itemId }) => itemId === pendingItem)!;
    expect(hiddenTrace).toMatchObject({ status: 'admitted', content: 'hidden_until_answer', targetId: 't1', level: 2, checks: { initial: { valid: true }, final: { valid: true } }, decision: { decision: 'keep', unresolvedSubstantialIssue: false } });
    for (const field of ['draft', 'solverInput', 'solverFeedback', 'finalItem'] as const) expect(hiddenTrace, field).not.toHaveProperty(field);
    expect(hiddenTrace.decision).not.toHaveProperty('rationale');
    expect(JSON.stringify(hiddenTrace)).not.toMatch(/LEFT JOIN|INNER JOIN|"correct"|Quale join|E21-TRAPPOLA|Il risolutore concorda/);
    // Steps with versions of models and prompts, the code's verdict on each output, and costs with provenance.
    expect(hiddenTrace.invocations.map(({ role }) => role)).toEqual(['exercise_generator', 'solver', 'exercise_generator']);
    for (const invocation of hiddenTrace.invocations) {
      expect(invocation).toMatchObject({ status: 'received', validation: 'accepted', model: invocation.role === 'solver' ? 'solver' : 'generator', promptVersion: expect.any(String) });
      expect(['provider_reported', 'catalog_estimate', 'subscription_equivalent', 'not_executed', 'unavailable', 'unknown']).toContain(invocation.cost.provenance);
    }
    expect(hiddenTrace.cost.calls).toBe(3);
    await client.submitExerciseAnswer(poolProject, { commandId: newCommandId(), exerciseId: pendingId, answer: { kind: 'answer', response: await leftJoin(ada, poolProject, pendingId) } });
    await expect.poll(async () => (await client.getExercise(poolProject, pendingId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
    await client.closeExerciseDifficulty(poolProject, { commandId: newCommandId(), exerciseId: pendingId, choice: 'effortful' });
    await expect.poll(async () => (await client.getExercise(poolProject, pendingId)).phase, { timeout: 90_000 }).toBe('evaluated');
    const updated = (await client.getTesterElo(poolProject)).administrations.find(({ exerciseId }) => exerciseId === pendingId)!;
    expect(updated).toMatchObject({ state: 'applied', originalPrediction: pending.originalPrediction, prediction: pending.prediction, shownAt: pending.shownAt });
    for (const field of ['ratingBefore', 'ratingAfter', 'delta', 'updatedAt'] as const) expect(updated[field], field).toBeDefined();
    expect(updated.eloScore === 0 || updated.eloScore === 1).toBe(true);
    expect(updated.delta).toBeCloseTo(updated.ratingAfter! - updated.ratingBefore!, 8);
    expect(updated.prediction.policyVersion).toEqual(expect.any(String));
    expect(Date.parse(updated.prediction.predictedAt)).toBeLessThanOrEqual(Date.parse(updated.updatedAt!));
    // `predictionUsedForUpdate`, when present, sits beside the original prediction and does not overwrite it.
    if (updated.predictionUsedForUpdate !== null) expect(updated.originalPrediction).toBe(pending.originalPrediction);
    // After the answer the trace is complete: initial draft, the solver's actual input and feedback, the generator's decision with its rationale, the final version.
    const trace = (await client.getTesterPreparations(poolProject)).preparations.find(({ itemId }) => itemId === pendingItem)!;
    expect(trace).toMatchObject({ workId: hiddenTrace.workId, content: 'available', decision: { decision: 'keep', rationale: 'Il risolutore concorda.' }, solverFeedback: { answer: 'LEFT JOIN' }, finalItem: { itemId: pendingItem } });
    expect(trace.draft).toMatchObject({ prompt: pendingView.item!.prompt });
    expect(trace.solverInput).toEqual(expect.any(Object));
    expect(JSON.stringify(trace.solverInput)).not.toContain('"correct"');

    // Clarification on another exercise (Tutor `explain`): counted on the item. IPOTESI: ammesso a completamento.
    // An observation after a clarification does not move the rating: the update is `skipped` with its reason, never an invented point.
    const clarifiedId = await administeredExerciseId(client, poolProject, { commandId: newCommandId(), targetId: 't1' });
    await expect.poll(async () => (await client.getExercise(poolProject, clarifiedId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
    await client.askExerciseClarification(poolProject, { commandId: newCommandId(), exerciseId: clarifiedId, question: 'Cosa si intende per corrispondenza?', draft: '' });
    await expect.poll(async () => (await client.getTesterPoolDiagnostics(poolProject)).items.reduce((sum, item) => sum + item.clarifications.count, 0), { timeout: 60_000 }).toBeGreaterThan(0);
    // The answer is refused while a clarification is still being answered: wait for the Tutor's explanation first.
    await expect.poll(async () => (await client.getExercise(poolProject, clarifiedId)).clarifications?.map(({ status }) => status), { timeout: 60_000 }).toEqual(['explained']);
    await client.submitExerciseAnswer(poolProject, { commandId: newCommandId(), exerciseId: clarifiedId, answer: { kind: 'answer', response: await leftJoin(ada, poolProject, clarifiedId) } });
    await expect.poll(async () => (await client.getExercise(poolProject, clarifiedId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
    await client.closeExerciseDifficulty(poolProject, { commandId: newCommandId(), exerciseId: clarifiedId, choice: 'effortful' });
    await expect.poll(async () => (await client.getExercise(poolProject, clarifiedId)).phase, { timeout: 90_000 }).toBe('evaluated');
    expect((await client.getTesterElo(poolProject)).administrations.find(({ exerciseId }) => exerciseId === clarifiedId)).toMatchObject({ state: 'skipped', reason: 'after_clarification' });
    // The signals measure the active evidences given without a clarification: the one after it is practice (spec «Osservazioni escluse»), still active on the item.
    const clarifiedView = await client.getExercise(poolProject, clarifiedId);
    if (clarifiedView.phase !== 'evaluated') throw new Error('not evaluated');
    const clarifiedItem = (await client.getTesterPoolDiagnostics(poolProject)).items.find(({ itemId }) => itemId === clarifiedView.item!.itemId)!;
    expect(clarifiedItem.activeEvidenceIds).toContain(clarifiedView.evidence.evidenceId);
    expect(clarifiedItem.signal!.evidences).toBe(clarifiedItem.activeEvidenceIds.length - 1);

    // Administrations until the trap has 3 valid evidences and its medium-band peers have some: always «LEFT JOIN». A passed peer does not
    // come back; the trap, never passed, does.
    const statuses: string[] = [];
    for (let round = 0; round < 24; round += 1) {
      const read = await client.getTesterPoolDiagnostics(poolProject);
      const trap = read.items.find(({ itemId }) => itemId === trapId)!;
      statuses.push(`${trap.signal?.evidences}:${trap.signal?.passRateGap.status}`);
      if ((trap.signal?.evidences ?? 0) >= 3 && (trap.signal?.peers.evidences ?? 0) >= 3) break;
      const { itemId, outcome } = await administerChoice(ada, poolProject);
      // IPOTESI: con «o1» la trappola fallisce e gli altri item passano.
      expect(outcome).toBe(itemId === trapId ? 'fail' : 'pass');
    }
    // IPOTESI: la trappola torna almeno tre volte (vedi intestazione).
    // Below three evidences the gap is not a signal (insufficient sample), whatever the rates.
    expect(statuses).toContain('2:insufficient_evidence');
    flaggedRead = await client.getTesterPoolDiagnostics(poolProject);
    const trap = flaggedRead.items.find(({ itemId }) => itemId === trapId)!;
    expect(trap.status).toBe('active');
    expect(trap.signal).toMatchObject({ passes: 0, passRate: 0, passRateGap: { status: 'flagged' }, flagged: true });
    expect(trap.signal!.evidences).toBeGreaterThanOrEqual(3);
    expect(trap.signal!.peers.passRate).toBeGreaterThanOrEqual(0.5);
    expect(trap.signal!.passRateGap.gapPoints!).toBeLessThanOrEqual(-50);
    // Sizes always shown; peers are active items of the same band only: the hard item is compared with nobody.
    expect(trap.signal!.peers.evidences).toBeGreaterThanOrEqual(3);
    const mediumPeers = flaggedRead.items.filter(({ targetId, level, band, status, itemId }) => targetId === 't1' && level === 2 && band === 'intermediate' && status === 'active' && itemId !== trapId);
    expect(trap.signal!.peers.items).toBeLessThanOrEqual(mediumPeers.length);
    const hard = flaggedRead.items.find(({ itemId }) => itemId === hardId)!;
    expect(hard.signal?.peers.items ?? 0).toBe(0);
    expect(hard.signal?.flagged ?? false).toBe(false);

    // A flag retires nothing, changes no band and leaves the selection as it was.
    expect(trap.band).toBe('intermediate');
    expect(trap.retirement).toBeUndefined();
    const selections = (await client.getTesterSelections(poolProject)).selections;
    expect(selections.length).toBeGreaterThan(0);
    // IPOTESI: la spiegazione della scelta non nomina segnalazioni, perché la segnalazione non entra nella scelta.
    expect(JSON.stringify(selections)).not.toMatch(/flag|segnalat/i);
    // The code proposes the trap again, a candidate as before. Passed peers do not come back and the item just used is never repeated, so
    // one fresh medium peer is prepared: whether the trap was the last item or not, the band offers a choice and the trap is back within
    // one turn of it (the least recently used item first).
    const fresh = await client.prepareExercise(poolProject, { commandId: newCommandId(), targetId: 't1', level: 2 });
    await expect.poll(async () => (await client.getProject(poolProject)).exercisePreparations?.find(({ workId }) => workId === fresh.workId)?.status, { timeout: 240_000 }).toBe('admitted');
    const candidates = new Set<string>();
    for (let round = 0; round < mediumPeers.length + 2 && !candidates.has(trapId); round += 1) candidates.add((await administerChoice(ada, poolProject)).itemId);
    expect(candidates.has(trapId)).toBe(true);
    expect((await client.getTesterPoolDiagnostics(poolProject)).items.find(({ itemId }) => itemId === trapId)?.status).toBe('active');

    // Two openings on request after errors on the trap: the second signal, with its count.
    for (const nodeId of ['subquery', 'window']) {
      const before = await client.getProject(poolProject);
      await client.activateSession(poolProject, { commandId: newCommandId(), expectedActivationVersion: before.focus.activationVersion, nodeId, access: 'learner_request' });
    }
    await expect.poll(async () => (await client.getTesterPoolDiagnostics(poolProject)).items.find(({ itemId }) => itemId === trapId)?.signal?.requestedOpenings, { timeout: 60_000 })
      .toEqual({ count: 2, status: 'flagged' });
    // No error on the hard item: the openings do not count there.
    expect((await client.getTesterPoolDiagnostics(poolProject)).items.find(({ itemId }) => itemId === hardId)?.signal?.requestedOpenings.count ?? 0).toBe(0);

    // A manual retirement (the tester's own decision): the surface shows how many active evidences stay on the retired item, and the replacement.
    const trapEvidences = (await client.getTesterPoolDiagnostics(poolProject)).items.find(({ itemId }) => itemId === trapId)!.activeEvidenceIds;
    await client.retireExerciseItem(poolProject, { commandId: newCommandId(), itemId: trapId, note: 'Opzione corretta sbagliata.' });
    await expect.poll(async () => (await client.getTesterPoolDiagnostics(poolProject)).items.find(({ itemId }) => itemId === trapId)?.status, { timeout: 60_000 }).toBe('retired');
    const retired = (await client.getTesterPoolDiagnostics(poolProject)).items.find(({ itemId }) => itemId === trapId)!;
    expect(retired.activeEvidenceIds).toEqual(trapEvidences);
    expect(retired.signal).toBeUndefined();
    await expect.poll(async () => {
      const read = await client.getTesterPoolDiagnostics(poolProject);
      return read.items.some(({ replacesItemId }) => replacesItemId === trapId) || read.failedReplacements.some(({ replacesItemId }) => replacesItemId === trapId);
    }, { timeout: 120_000 }).toBe(true);

    // Preparation jobs, cycles and costs with provenance: readable from the facts already collected.
    const operations = await client.getTesterOperations(poolProject);
    expect(operations.jobs.some(({ type }) => /preparation/.test(type))).toBe(true);
    expect(operations.administrations.find(({ exerciseId }) => exerciseId === pendingId)?.cycles.length ?? 0).toBeGreaterThan(0);
    const costs = await raw(ada, `/api/projects/${poolProject}/costs`);
    expect(costs.status).toBe(200);
    // Every call carries its provenance (I09: reported, catalogue estimate, equivalent consumption, not executed, without a known cost); the preparation's calls are outside the sessions.
    type CostPart = { calls: number; byProvenance: Record<string, number>; callList: { role: string; provenance: string }[] };
    const costView = await costs.json() as { sessions: CostPart[]; outsideSessions: CostPart };
    const parts = [...costView.sessions, costView.outsideSessions];
    for (const part of parts) {
      expect(Object.values(part.byProvenance).reduce((sum, count) => sum + count, 0)).toBe(part.calls);
      for (const call of part.callList) expect(['provider_reported', 'catalog_estimate', 'subscription_equivalent', 'not_executed', 'unavailable', 'unknown']).toContain(call.provenance);
    }
    expect(costView.outsideSessions.callList.some(({ role }) => role === 'exercise_generator')).toBe(true);
    expect(costView.outsideSessions.callList.some(({ role }) => role === 'solver')).toBe(true);

    // The traces are the owner's tester view: another account reads nothing, and the owner reads nothing with the view off.
    expect((await raw(bruno, `/api/projects/${poolProject}/tester/preparations`)).status).toBe(404);
    await client.setTesterView({ active: false });
    expect((await raw(ada, `/api/projects/${poolProject}/tester/preparations`)).status).toBe(403);
    await client.setTesterView({ active: true });
    expect((await client.getTesterPreparations(poolProject)).preparations.length).toBeGreaterThan(0);
  }, 1_500_000);

  it('guasto simulato su account di prova: «Valutazione non disponibile» senza evidenza, riprova; effetti verificati con POST, SSE e snapshot', async () => {
    openProject = await project(ada, 'Guasti', [{ targetId: 't2', level: 2 }]);
    brunoProject = await project(bruno, 'Reale', [{ targetId: 't2', level: 2 }]);
    // A real account is refused; Ada's simulation touches her project only.
    const refused = await simulate(bruno, brunoProject, 'reviewer', 'provider_failure');
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: 'simulation_not_allowed' });
    expect([403, 404]).toContain((await simulate(ada, brunoProject, 'reviewer', 'provider_failure')).status);

    openExerciseId = await openExercise(ada, openProject);
    const armed = await simulate(ada, openProject, 'reviewer', 'provider_failure');
    expect(armed.status).toBe(202);
    const brunoExercise = await openExercise(bruno, brunoProject);
    await submitOpen(bruno, brunoProject, brunoExercise);
    await expect.poll(async () => (await bruno.client.getExercise(brunoProject, brunoExercise)).phase, { timeout: 90_000 }).toBe('evaluated');

    const from = (await ada.client.getProject(openProject)).asOfSeq;
    const stream = events(ada, openProject, from, (names) => names.includes('exercise_evaluation_failed'));
    await submitOpen(ada, openProject, openExerciseId);
    const failedEvents = await stream;
    expect(failedEvents.names).toContain('exercise_evaluation_failed');
    const failed = await ada.client.getExercise(openProject, openExerciseId);
    expect(failed.phase).toBe('error');
    expect(failed).not.toHaveProperty('evidence');
    expect((await ada.client.getTesterElo(openProject)).administrations.find(({ exerciseId }) => exerciseId === openExerciseId)?.state).toBe('pending');
    // An answer whose evaluation failed shows no solution: the preparation trace of its item stays structure only.
    const openItem = failed.item!.itemId;
    expect((await ada.client.getTesterPreparations(openProject)).preparations.find(({ itemId }) => itemId === openItem)).toMatchObject({ content: 'hidden_until_answer' });

    // The retry is a real evaluation: effects seen with SSE and the snapshot.
    const retryFrom = (await ada.client.getProject(openProject)).asOfSeq;
    const retryStream = events(ada, openProject, retryFrom, (names) => names.includes('exercise_evaluation_completed'));
    await ada.client.retryExerciseEvaluation(openProject, { commandId: newCommandId(), exerciseId: openExerciseId });
    const completedEvents = await retryStream;
    expect(completedEvents.names).toContain('exercise_evaluation_completed');
    await expect.poll(async () => (await ada.client.getExercise(openProject, openExerciseId)).phase, { timeout: 90_000 }).toBe('evaluated');
    const evaluated = await ada.client.getExercise(openProject, openExerciseId);
    if (evaluated.phase !== 'evaluated') throw new Error('not evaluated');
    expect(evaluated.evidence.outcome).toBe('pass');
    const openTrace = (await ada.client.getTesterPreparations(openProject)).preparations.find(({ itemId }) => itemId === openItem)!;
    expect(openTrace).toMatchObject({ content: 'available', finalItem: { itemId: openItem } });
    expect(openTrace.draft).toBeDefined();
    const snapshot = await ada.client.getProject(openProject);
    expect(snapshot.exercises?.find(({ exerciseId }) => exerciseId === openExerciseId)?.phase).toBe('evaluated');
    const cycles = (await ada.client.getTesterOperations(openProject)).administrations.find(({ exerciseId }) => exerciseId === openExerciseId)!.cycles;
    expect(cycles.map(({ status }) => status)).toEqual(['error', 'evaluated']);

    // Preparation and replacement phases, seen by SSE after the POST, on a third item.
    const replacementFrom = (await ada.client.getProject(openProject)).asOfSeq;
    const replacementStream = events(ada, openProject, replacementFrom, (names) => names.includes('exercise_item_retired') && names.some((name) => /preparation/.test(name)));
    await ada.client.retireExerciseItem(openProject, { commandId: newCommandId(), itemId: openItem, note: 'Verifica QA della sostituzione.' });
    const replacementEvents = await replacementStream;
    expect(replacementEvents.names).toContain('exercise_item_retired');
    // IPOTESI: il nome dell'evento di preparazione contiene «preparation».
    expect(replacementEvents.names.some((name) => /preparation/.test(name))).toBe(true);
    await expect.poll(async () => (await ada.client.getProject(openProject)).exercisePreparations?.some(({ status }) => status === 'admitted' || status === 'hold' || status === 'failed'), { timeout: 120_000 }).toBe(true);

    // Reserved diagnostics never appear in ordinary answers (snapshot, exercise, stream).
    for (const ordinary of [JSON.stringify(await ada.client.getProject(openProject)), JSON.stringify(await ada.client.getExercise(openProject, openExerciseId)), failedEvents.text, completedEvents.text, replacementEvents.text]) {
      expect(ordinary).not.toMatch(RESERVED);
    }
    // Bruno's real work: evaluated by the real Reviewer, no simulation in his jobs.
    const brunoOperations = await bruno.client.getTesterOperations(brunoProject);
    // IPOTESI: un solo ciclo di valutazione per l'esercizio di Bruno.
    expect(brunoOperations.administrations.find(({ exerciseId }) => exerciseId === brunoExercise)!.cycles.map(({ status }) => status)).toEqual(['evaluated']);
    expect(JSON.stringify(brunoOperations)).not.toContain('"simulated":true');
  }, 900_000);

  it('oltre la scadenza tecnica il dato pedagogico resta; log Elo senza risposte né codice; amministratore escluso; export senza item mai somministrati', async () => {
    const eloBefore = await ada.client.getTesterElo(poolProject);
    const poolBefore = await ada.client.getTesterPoolDiagnostics(poolProject);
    const openEloBefore = await ada.client.getTesterElo(openProject);
    // An answer with code, in an open exercise: the Elo logs must not copy it.
    const codeExercise = await openExercise(ada, openProject);
    await submitOpen(ada, openProject, codeExercise, `${CODE_ANSWER} — chiave del cliente, una sola`);
    await expect.poll(async () => (await ada.client.getExercise(openProject, codeExercise)).phase, { timeout: 90_000 }).toBe('evaluated');

    await travelTo(DAY0 + 91 * DAY + HOUR);
    // Audit and replay data stay: predictions, updates and the signals' evidences.
    expect((await ada.client.getTesterElo(poolProject)).administrations).toEqual(eloBefore.administrations);
    expect((await ada.client.getTesterElo(openProject)).administrations).toEqual(expect.arrayContaining(openEloBefore.administrations));
    const poolAfter = await ada.client.getTesterPoolDiagnostics(poolProject);
    for (const item of poolBefore.items) {
      expect(poolAfter.items.find(({ itemId }) => itemId === item.itemId)?.activeEvidenceIds, item.itemId).toEqual(item.activeEvidenceIds);
    }
    // Elo logs copy neither answer nor code.
    const eloText = JSON.stringify(await ada.client.getTesterElo(openProject));
    for (const secret of [OPEN_ANSWER, CODE_ANSWER, 'e21_marker', 'E21-RISPOSTA-APERTA']) expect(eloText).not.toContain(secret);
    const exported = await exportOf(ada);
    const eloHistory = JSON.stringify(exported.category('elo_history').records);
    expect(eloHistory.length).toBeGreaterThan(2);
    for (const secret of ['e21_marker', 'E21-RISPOSTA-APERTA']) expect(eloHistory).not.toContain(secret);

    // Items never administered do not enter the personal export; administered ones do.
    const administered = new Set([...eloBefore.administrations, ...openEloBefore.administrations].map(({ itemId }) => itemId));
    const neverShown = poolAfter.items.map(({ itemId }) => itemId).filter((itemId) => !administered.has(itemId) && !poolAfter.items.find((item) => item.itemId === itemId)!.activeEvidenceIds.length);
    // IPOTESI: l'export porta gli id degli item somministrati (evidenze F22 con `poolItemId`).
    for (const itemId of administered) expect(exported.all).toContain(itemId);
    // IPOTESI: la sostituzione della trappola esiste ed è stata preparata ma non somministrata.
    expect(neverShown.length).toBeGreaterThan(0);
    for (const itemId of neverShown) expect(exported.all, itemId).not.toContain(itemId);

    // A telemetry copy does not replace product data: Bruno asks for removal of his copies; his evidences and Elo stay.
    const brunoElo = await bruno.client.getTesterElo(brunoProject);
    const removal = await raw(bruno, '/api/commands/request_telemetry_deletion', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId() }) });
    expect(removal.status).toBe(202);
    expect((await bruno.client.getTesterElo(brunoProject)).administrations).toEqual(brunoElo.administrations);
    expect((await exportOf(bruno)).category('evidences').records.length).toBeGreaterThan(0);

    // The administrator reads no exercise, answer, outcome or diagnostic of a learner.
    const exerciseId = eloBefore.administrations[0]!.exerciseId;
    for (const path of [
      `/api/projects/${poolProject}/exercises/${exerciseId}`, `/api/projects/${poolProject}/tester/pool-diagnostics`, `/api/projects/${poolProject}/tester/elo`,
      `/api/projects/${poolProject}/tester/selections`, `/api/projects/${poolProject}/tester/operations`, `/api/projects/${poolProject}/tester/preparations`, `/api/projects/${poolProject}/costs`,
      `/api/projects/${poolProject}`,
    ]) expect([403, 404], path).toContain((await raw(admin, path)).status);
    const adminText = JSON.stringify([await admin.client.listAccounts(), await admin.client.getAdminDiagnostics()]);
    for (const secret of [trapId, exerciseId, 'E21-RISPOSTA-APERTA', TRAP_PROMPT]) expect(adminText).not.toContain(secret);
  }, 900_000);
});
