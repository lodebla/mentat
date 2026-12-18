// File: tests/V14-acceptance.test.ts
// Acceptance test di V14, da ticket e spec.
//
// Reali (integration/mvp):
// - flusso di review V07–V13 (`getReviewPlan`, `startReview { expectedPlanVersion }`, sessioni del giorno);
// - storia del progetto (`getProjectEventHistory`, eventi `{ type, seq, eventId, data }`, `review_plan_versioned` con `trigger`);
// - GET /api/projects/:id/memory?atSeq=; GET /api/projects/:id/progress-reading (`measures`, `retention`);
// - export F22 con le categorie V13 `review_policies` (policy completa) e `review_budgets`;
// - `mentat update --json` (F24: `{ status: 'updated', … }`); harness `restart`, `killWorkers`, `startWorker`, `stopWorkersGracefully`.
// Ipotesi verificate:
// - seam di test della build: `environment.restart({ memoryPolicy: { configuration?: { desiredRetention?: number },
//   libraryVersion?: string, recallRuleVersion?: string } })` simula una build con quella libreria, configurazione o regola. Come le
//   revisioni T25, resta in vigore ai riavvii successivi finché non è sostituita; in produzione la policy resta una sola (nessuna API la sceglie);
// - `mentat update --json` aggiunge `memoryPolicy: { status: 'unchanged' | 'registered', version, previousVersion, rebuild: 'none' | 'queued' }`;
// - per progetto un evento `memory_policy_migrated { policyVersion, previousPolicyVersion }`; le istantanee della migrazione citano quell'evento;
//   i piani non iniziati rigenerati sono un nuovo `review_plan_versioned` con `trigger: 'policy_migration'`.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { inflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt, ReviewPlanSession } from '../packages/contract/src/index';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';
import { isProjectSnapshotEventType } from '../apps/web/src/lib/project-events';

type Jar = { cookie: string };
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
type Learner = { email: string; jar: Jar; client: MentatClient; accountId: string; projectIds: string[] };
type HistoryEvent = { type: string; seq: number; eventId: string; data: Record<string, unknown> };
type MemoryEntry = { targetId: string; targetRevision: string; eventId: string; eventSeq: number; memory: { status: string; dueAt: string | null } & Record<string, unknown>; policy: { schedulerPolicyVersion: string; libraryVersion: string; recallRuleVersion: string } & Record<string, unknown> };
type UpdateReport = { status: string; memoryPolicy: { status: string; version: string; previousVersion: string | null; rebuild: string } };
type MemoryPolicyOverride = { configuration?: { desiredRetention?: number }; libraryVersion?: string; recallRuleVersion?: string };

const ADMIN_EMAIL = 'v14-admin@example.test';
const PASSWORD = 'a-long-v14-password';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DAY0 = Date.parse('2026-07-06T07:00:00.000Z');
/** Days 0–2, all before the first migration (the progress reading's `from`/`to`). */
const PAST_PERIOD = '?from=2026-07-06T00:00:00.000Z&to=2026-07-08T23:59:59.000Z';
const TARGET_IDS = ['t1', 't2', 't3', 't4'];
const performanceId = crypto.randomUUID();

let now = new Date(DAY0);
let environment: TestEnvironment;
let providerUrl = '';
const adminJar: Jar = { cookie: '' };
let admin: MentatClient;
const learners: Learner[] = [];
// Shared between the two tests: the facts read before the first migration.
const before = new Map<string, { seq: number; memory: MemoryEntry[]; history: HistoryEvent[] }>();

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

const provider: Server = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    let name = input.tools[0]!.function.name;
    let output: unknown;
    if (input.model === 'roadmap') {
      output = {
        version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: TARGET_IDS.map((id) => ({ id, conceptId: 'joins', revision: '1', statement: `Spiegare ${id}`, requiredLevel: 2 })),
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      };
    } else if (input.model === 'generator' && name === 'submit_exercise_decision') {
      output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(userText(input)) as { draft?: object }).draft };
    } else if (input.model === 'generator') {
      const preparation = JSON.parse(userText(input)) as { itemId?: string; targetId?: string; targetRevision?: string };
      name = 'submit_exercise_draft';
      output = { item: {
        itemId: preparation.itemId, knowledgeTarget: preparation.targetId ?? 't1', targetRevision: preparation.targetRevision ?? '1', memoryMeasurement: 'recall',
        difficultyBand: 'intermediate', level: 2, type: 'completion', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?', ordered: true,
        spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 60, version: 1, status: 'draft',
      } };
    } else if (input.model === 'solver') {
      name = 'submit_solver_feedback';
      output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
    } else {
      response.writeHead(500).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(`data: ${JSON.stringify({ id: 'v14', object: 'chat.completion.chunk', created: 1, model: input.model,
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"v14","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

async function getJson<T>(path: string, jar: Jar): Promise<T> {
  const response = await fetchWith(jar)(`${environment.baseUrl}${path}`);
  expect(response.status, path).toBe(200);
  return await response.json() as T;
}

async function answer(learner: Learner, projectId: string, exerciseId: string, verdict: 'right' | 'wrong' = 'right'): Promise<void> {
  const { client } = learner;
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: verdict === 'right' ? 'LEFT JOIN' : 'INNER JOIN' }] } } });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
}

/** A learner with `projects` projects whose four targets were learned at DAY0 (one wrong answer on t4, so observations differ). */
async function enrol(email: string, projects: number): Promise<Learner> {
  const account = await admin.createAccount({ email, password: PASSWORD, birthYear: 1995 });
  const jar: Jar = { cookie: '' };
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: fetchWith(jar) });
  await client.login({ identifier: email, password: PASSWORD });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false } });
  const learner: Learner = { email, jar, client, accountId: account.accountId, projectIds: [] };
  for (let index = 0; index < projects; index += 1) {
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: `Join ${index} ${email}`, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    const preparations: AcceptedReceipt[] = [];
    for (const targetId of [...TARGET_IDS, ...TARGET_IDS]) preparations.push(await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 }));
    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return preparations.every(({ workId }) => snapshot.exercisePreparations?.find((entry) => entry.workId === workId)?.status === 'admitted');
    }, { timeout: 180_000 }).toBe(true);
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    for (const targetId of TARGET_IDS) {
      // The learner already passed the target at level 1: the study exercise is the level-2 recall item.
      await seedStudyPass(environment.databaseUrl, { projectId, targetId, at: now });
      await answer(learner, projectId, await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId }), targetId === 't4' ? 'wrong' : 'right');
    }
    learner.projectIds.push(projectId);
  }
  learners.push(learner);
  return learner;
}

async function signIn(learner: Learner): Promise<void> {
  learner.jar.cookie = '';
  learner.client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: fetchWith(learner.jar) });
  await learner.client.login({ identifier: learner.email, password: PASSWORD });
}
async function restart(options?: { memoryPolicy?: MemoryPolicyOverride; beforeStart?: () => Promise<void>; withoutWorker?: boolean }): Promise<void> {
  // The harness option `memoryPolicy` (V14): a build with that library, configuration or rule, until another replaces it.
  await environment.restart(options);
  adminJar.cookie = '';
  admin = new MentatClient({ baseUrl: environment.baseUrl!, fetch: fetchWith(adminJar) });
  await admin.login({ identifier: ADMIN_EMAIL, password: PASSWORD });
  for (const learner of learners) await signIn(learner);
}
/**
 * The installation of a build with another policy: stopped, `mentat update` of the new build (its report), then started (the worker
 * too, unless `withoutWorker`). Web and worker of a build whose policy is not registered wait for the update
 * (tests/V14-memory-policy.test.ts), so the update comes before the start.
 */
async function install(memoryPolicy: MemoryPolicyOverride, options: { beforeUpdate?: () => Promise<void>; withoutWorker?: boolean } = {}): Promise<UpdateReport> {
  let report: UpdateReport | null = null;
  await restart({ memoryPolicy, withoutWorker: options.withoutWorker ?? false, beforeStart: async () => { await options.beforeUpdate?.(); report = await update(); } });
  return report!;
}
async function travelTo(instant: number): Promise<void> {
  now = new Date(instant);
  await restart();
}

interface DayThree {
  readonly startedSession: ReviewPlanSession;
  readonly evidenceBefore: Map<string, unknown[]>;
  readonly readingBefore: Map<string, unknown>;
  readonly exportBefore: (id: string) => Record<string, unknown>[];
}
let dayThreeOnce: Promise<DayThree> | null = null;
/**
 * Enrolment on day 0 and day 3 before any migration (shared by both tests, run once whichever runs first, inside the test because the
 * enrolment waits with `expect.poll`): Ada starts a review in her first project and leaves its first trial open (shown, unanswered);
 * the rest stays proposed. The facts read here fill `before`.
 */
function dayThree(): Promise<DayThree> {
  dayThreeOnce ??= (async () => {
    await enrol('v14-ada@example.test', 2);
    await enrol('v14-bruno@example.test', 1);
    const [ada, bruno] = learners as [Learner, Learner];
    const [adaStarted] = ada.projectIds as [string, string];
    await travelTo(DAY0 + 3 * DAY);
    await ada.client.setReviewDuration({ commandId: newCommandId(), minutes: 10 });
    const planBefore = await ada.client.getReviewPlan();
    // IPOTESI: al terzo giorno entrambi i progetti di Ada hanno review proposte.
    expect(planBefore.projects.length).toBe(2);
    await ada.client.startReview(adaStarted, { commandId: newCommandId(), expectedPlanVersion: planBefore.version });
    await expect.poll(async () => ((await ada.client.getProject(adaStarted)).exercises ?? []).some(({ phase }) => phase === 'awaiting_answer'), { timeout: 60_000 }).toBe(true);
    const startedSession = (await ada.client.getReviewPlan()).sessions.find(({ projectId }) => projectId === adaStarted)!;
    expect(startedSession.status).toBe('active');
    await bruno.client.getReviewPlan();

    const evidenceBefore = new Map<string, unknown[]>();
    const readingBefore = new Map<string, unknown>();
    for (const { learner, projectId } of allProjects()) {
      const history = await settledHistory(learner, projectId);
      const seq = history.at(-1)!.seq;
      before.set(projectId, { seq, memory: await memoryAt(learner, projectId, seq), history });
      evidenceBefore.set(projectId, await evidenceFacts(learner, projectId));
      const reading = await getJson<{ measures: unknown; retention: unknown }>(`/api/projects/${projectId}/progress-reading`, learner.jar);
      const past = await getJson<{ reviews: unknown }>(`/api/projects/${projectId}/progress-reading${PAST_PERIOD}`, learner.jar);
      readingBefore.set(projectId, { measures: reading.measures, retention: reading.retention, pastReviews: past.reviews });
      for (const entry of before.get(projectId)!.memory) expect(entry.policy).toMatchObject({ schedulerPolicyVersion: 'fsrs-v1', libraryVersion: '6.0.0', recallRuleVersion: 'recall-rating-v1' });
    }
    return { startedSession, evidenceBefore, readingBefore, exportBefore: await exportOf(ada) };
  })();
  return dayThreeOnce;
}

async function historyOf(learner: Learner, projectId: string): Promise<HistoryEvent[]> {
  const events: HistoryEvent[] = [];
  for (let cursor: number | undefined; ;) {
    const page = await learner.client.getProjectEventHistory(projectId, cursor, 100);
    events.push(...(page.events as unknown as HistoryEvent[]));
    if (page.nextBefore === null) return events.sort((left, right) => left.seq - right.seq);
    cursor = page.nextBefore;
  }
}
/**
 * The stored facts of a history. The history route shows the project-snapshot events (creation, archive) with the project as it is now,
 * memory included, so their `data` follows every later fact by design: compared without it.
 */
const storedFacts = (history: readonly HistoryEvent[]) =>
  history.map((event) => (isProjectSnapshotEventType(event.type) ? { ...event, data: 'current project snapshot' } : event));
const lastSeq = async (learner: Learner, projectId: string) => Math.max(0, ...(await historyOf(learner, projectId)).map(({ seq }) => seq));

// Starting a review can refill the pool. Snapshot the history only once those writes have finished.
async function settledHistory(learner: Learner, projectId: string): Promise<HistoryEvent[]> {
  await expect.poll(async () => (await learner.client.getProject(projectId)).exercisePreparations?.some(({ status }) => status === 'pending'),
    { timeout: 180_000 }).toBe(false);
  return historyOf(learner, projectId);
}
const memoryAt = async (learner: Learner, projectId: string, seq: number) =>
  (await getJson<{ memory: MemoryEntry[] }>(`/api/projects/${projectId}/memory?atSeq=${seq}`, learner.jar)).memory.sort((left, right) => left.targetId.localeCompare(right.targetId));
const migrations = async (learner: Learner, projectId: string) => (await historyOf(learner, projectId)).filter(({ type }) => type === 'memory_policy_migrated');
const update = async () => JSON.parse(await environment.runCli(['update', '--json'])) as UpdateReport;
const allProjects = () => learners.flatMap((learner) => learner.projectIds.map((projectId) => ({ learner, projectId })));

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
async function exportOf(learner: Learner): Promise<(id: string) => Record<string, unknown>[]> {
  await learner.client.requestDataExport({ commandId: newCommandId() });
  await expect.poll(async () => (await learner.client.getDataExport())?.status, { timeout: 120_000 }).toBe('completed');
  const response = await fetchWith(learner.jar)(`${environment.baseUrl}${(await learner.client.getDataExport())!.downloadUrl!}`);
  expect(response.status).toBe(200);
  const entries = readZip(Buffer.from(await response.arrayBuffer()));
  return (id) => (JSON.parse(entries.get(`data/${id}.json`)!.toString('utf8')) as { records: Record<string, unknown>[] }).records;
}
/** The evidence facts that must never move: outcome, recall, rating, rule and times, per exercise. */
async function evidenceFacts(learner: Learner, projectId: string): Promise<unknown[]> {
  const exercises = (await learner.client.getProject(projectId)).exercises ?? [];
  const facts = [];
  for (const { exerciseId } of exercises) {
    const view = await learner.client.getExercise(projectId, exerciseId);
    if (view.phase === 'evaluated') {
      const { evidenceId, outcome, recallOutcome, fsrsRating, recallRuleVersion } = view.evidence;
      facts.push({ exerciseId, evidenceId, outcome, recallOutcome, fsrsRating, recallRuleVersion, answeredAt: (view as unknown as { answeredAt?: string }).answeredAt ?? null });
    } else {
      facts.push({ exerciseId, phase: view.phase });
    }
  }
  return facts;
}
async function waitForMigration(policyVersion: string): Promise<void> {
  for (const { learner, projectId } of allProjects()) {
    await expect.poll(async () => (await migrations(learner, projectId)).filter(({ data }) => data.policyVersion === policyVersion).length, { timeout: 180_000 }).toBe(1);
  }
}

describe('V14 acceptance: una nuova policy FSRS si registra con `mentat update` e migra ogni progetto per intero, senza riscrivere il passato', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    providerUrl = `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => now } });
    admin = new MentatClient({ baseUrl: environment.baseUrl!, fetch: fetchWith(adminJar) });
    await admin.bootstrap({ code: await createBootstrapCode(environment), email: ADMIN_EMAIL, password: PASSWORD, birthYear: 1990 });
    await admin.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer']] as const) {
      await admin.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    // The learners are enrolled by `dayThree()`, inside the tests (it waits with `expect.poll`).
  }, 900_000);

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
  });

  it('cambio di configurazione: nuova policy esplicita, ricostruzione per progetto, istantanee all’evento, solo i piani non iniziati rigenerati', async () => {
    const { startedSession, evidenceBefore, readingBefore, exportBefore } = await dayThree();
    const [ada] = learners as [Learner, Learner];
    const [adaStarted, adaOther] = ada.projectIds as [string, string];

    // An ordinary restart and an update with the same build reinterpret nothing.
    await restart();
    const unchanged = await update();
    expect(unchanged.status).toBe('updated');
    expect(unchanged.memoryPolicy).toMatchObject({ status: 'unchanged', version: 'fsrs-v1', rebuild: 'none' });
    for (const { learner, projectId } of allProjects()) {
      expect(storedFacts(await historyOf(learner, projectId))).toEqual(storedFacts(before.get(projectId)!.history));
    }

    // A build with another configuration: until `mentat update` registers it, nothing of the past moves (its web and worker wait).
    const registered = await install({ configuration: { desiredRetention: 0.8 } }, {
      beforeUpdate: async () => {
        expect(JSON.parse(await environment.runCli(['memory-policy', 'status']))).toMatchObject({ active: 'fsrs-v1', pendingProjects: 0 });
        // The operational status of the new build is not ready while its policy is not registered.
        expect(JSON.parse(await environment.runCli(['status', '--json']))).toMatchObject({ overall: 'not_ready', memoryPolicy: { active: 'fsrs-v1', buildPolicyRegistered: false } });
      },
    });
    for (const { learner, projectId } of allProjects()) expect(storedFacts((await historyOf(learner, projectId)).slice(0, before.get(projectId)!.history.length))).toEqual(storedFacts(before.get(projectId)!.history));
    expect(registered.status).toBe('updated');
    expect(registered.memoryPolicy).toMatchObject({ status: 'registered', previousVersion: 'fsrs-v1', rebuild: 'queued' });
    const version = registered.memoryPolicy.version;
    expect(version).not.toBe('fsrs-v1');
    // Registered once: a second update finds nothing to do.
    expect((await update()).memoryPolicy).toMatchObject({ status: 'unchanged', version, rebuild: 'none' });
    await waitForMigration(version);

    for (const { learner, projectId } of allProjects()) {
      const [migration] = await migrations(learner, projectId);
      expect(migration!.data).toMatchObject({ policyVersion: version, previousPolicyVersion: 'fsrs-v1' });
      // Every target recalculated, its snapshot referring to the migration event, with the new policy; one each.
      const migrated = await memoryAt(learner, projectId, migration!.seq);
      expect(migrated.map(({ targetId }) => targetId)).toEqual(before.get(projectId)!.memory.map(({ targetId }) => targetId));
      for (const entry of migrated) {
        expect(entry.eventId, entry.targetId).toBe(migration!.eventId);
        expect(entry.policy.schedulerPolicyVersion).toBe(version);
      }
      // The project's learning read model follows the migration in the same transaction: same due dates and policy as the memory.
      const project = await learner.client.getProject(projectId);
      // The contract leaves the cached learning read model untyped (a record); its memory projection is read here by name.
      const learning = project.learning as { projections: { memory: { targetId: string; status: string; dueAt: string | null; schedulerVersion?: string }[] } };
      expect(learning.projections.memory.filter(({ status }) => status === 'scheduled').map(({ targetId, dueAt, schedulerVersion }) => ({ targetId, dueAt, schedulerVersion }))
        .sort((left, right) => left.targetId.localeCompare(right.targetId)))
        .toEqual(migrated.filter(({ memory }) => memory.status === 'scheduled').map(({ targetId, memory }) => ({ targetId, dueAt: memory.dueAt, schedulerVersion: version })));
      // Historical snapshots unchanged: the replay at the old sequence reads the policy of that time, without the old library.
      expect(await memoryAt(learner, projectId, before.get(projectId)!.seq)).toEqual(before.get(projectId)!.memory);
      // Evidences, recall outcomes, ratings, original times, history and progress unchanged.
      expect(await evidenceFacts(learner, projectId)).toEqual(evidenceBefore.get(projectId));
      const history = await historyOf(learner, projectId);
      expect(storedFacts(history.slice(0, before.get(projectId)!.history.length))).toEqual(storedFacts(before.get(projectId)!.history));
      const reading = await getJson<{ measures: unknown; retention: unknown }>(`/api/projects/${projectId}/progress-reading`, learner.jar);
      // Adherence and coverage of a period before the migration read the deadlines of their time (snapshots), not the new policy's.
      const past = await getJson<{ reviews: unknown }>(`/api/projects/${projectId}/progress-reading${PAST_PERIOD}`, learner.jar);
      expect(past.reviews).not.toBeNull();
      // IPOTESI: misure e ritenzione della lettura personale non dipendono dalla policy corrente.
      expect({ measures: reading.measures, retention: reading.retention, pastReviews: past.reviews }).toEqual(readingBefore.get(projectId));
    }
    // The recalculation is real: with a lower desired retention at least one due date moves later.
    const dueBefore = before.get(adaOther)!.memory.map(({ memory }) => memory.dueAt);
    const dueAfter = (await memoryAt(ada, adaOther, (await migrations(ada, adaOther))[0]!.seq)).map(({ memory }) => memory.dueAt);
    // IPOTESI: retention desiderata 0.8 → intervalli più lunghi.
    expect(dueAfter.some((due, index) => due !== null && dueBefore[index] !== null && Date.parse(due) > Date.parse(dueBefore[index]!))).toBe(true);

    // Plans: the started session, its shown trial and its version are kept; only the not-started plans are regenerated.
    const planAfter = await ada.client.getReviewPlan();
    const sessionAfter = planAfter.sessions.find(({ sessionId }) => sessionId === startedSession.sessionId)!;
    expect(sessionAfter).toMatchObject({ status: 'active', reviewIds: startedSession.reviewIds, targetIds: startedSession.targetIds, startedAt: startedSession.startedAt });
    expect(((await ada.client.getProject(adaStarted)).exercises ?? []).filter(({ phase }) => phase === 'awaiting_answer').length).toBe(1);
    const regenerated = (await historyOf(ada, adaOther)).filter(({ type, seq }) => type === 'review_plan_versioned' && seq > before.get(adaOther)!.seq);
    // IPOTESI: trigger `policy_migration`.
    expect(regenerated.map(({ data }) => data.trigger)).toContain('policy_migration');
    expect((await historyOf(ada, adaStarted)).filter(({ type, seq, data }) => type === 'review_plan_versioned' && seq > before.get(adaStarted)!.seq && data.trigger === 'policy_migration')
      .flatMap(({ data }) => (data.items as { targetId: string }[]).map(({ targetId }) => targetId))).not.toEqual(expect.arrayContaining(startedSession.targetIds));
    // The single budget across projects holds.
    expect(planAfter.totalEstimatedSeconds).toBeLessThanOrEqual(planAfter.budgetSeconds);
    expect(planAfter.budgetSeconds).toBe(10 * 60);

    // Export: historical plan versions and snapshots kept; both policies, the new one with its full configuration.
    const exportAfter = await exportOf(ada);
    for (const id of ['memory_snapshots', 'evidences', 'review_budgets']) expect(exportAfter(id), id).toEqual(expect.arrayContaining(exportBefore(id)));
    // Every plan version stays, identical but for the status of the proposals nobody started that the regenerated plan supersedes (as
    // every new plan version does, V03/V10); started or completed reviews stay identical, status included.
    type ExportedReview = { reviewId: string; projectId: string; status: string; plannedItems: { targetId: string }[] };
    type ExportedPlan = { planId: string; planDay: string; version: number; trigger: string; calculatedAt: string; reviews: ExportedReview[] };
    const plansAfter = exportAfter('review_plans') as unknown as ExportedPlan[];
    const replaced: ExportedReview[] = [];
    for (const plan of exportBefore('review_plans') as unknown as ExportedPlan[]) {
      const after = plansAfter.find(({ planId }) => planId === plan.planId);
      expect(after, plan.planId).toBeDefined();
      const superseded = after!.reviews.filter(({ reviewId, status }) => status === 'superseded' && plan.reviews.find((review) => review.reviewId === reviewId)?.status === 'proposed');
      replaced.push(...superseded);
      const ids = new Set(superseded.map(({ reviewId }) => reviewId));
      expect({ ...after!, reviews: after!.reviews.map((review) => (ids.has(review.reviewId) ? { ...review, status: 'proposed' } : review)) }, plan.planId).toEqual(plan);
    }
    // No review lost or doubled: each superseded proposal comes back in the regenerated plan (same project and targets), or its absence is
    // explained by the due date the new policy computes; no target is live twice on the day.
    const migrationPlan = plansAfter.find(({ trigger }) => trigger === 'policy_migration')!;
    expect(migrationPlan).toBeDefined();
    expect(replaced.length).toBeGreaterThan(0);
    const live = plansAfter.filter(({ planDay }) => planDay === migrationPlan.planDay).flatMap(({ reviews }) => reviews).filter(({ status }) => status === 'proposed' || status === 'started');
    const liveTargets = live.flatMap(({ projectId, plannedItems }) => plannedItems.map(({ targetId }) => `${projectId}/${targetId}`));
    expect(new Set(liveTargets).size).toBe(liveTargets.length);
    let reproposed = 0;
    for (const review of replaced) {
      const migrated = await memoryAt(ada, review.projectId, (await migrations(ada, review.projectId))[0]!.seq);
      for (const { targetId } of review.plannedItems) {
        if (liveTargets.includes(`${review.projectId}/${targetId}`)) { reproposed += 1; continue; }
        const dueAt = migrated.find((entry) => entry.targetId === targetId)?.memory.dueAt ?? null;
        expect(dueAt !== null && Date.parse(dueAt) > Date.parse(migrationPlan.calculatedAt), `${review.projectId}/${targetId}`).toBe(true);
      }
    }
    // The positive case: the regenerated plan is not empty, at least one replaced target is proposed again.
    expect(reproposed).toBeGreaterThan(0);
    const policies = exportAfter('review_policies');
    expect(policies.map((policy) => policy.schedulerPolicyVersion).sort()).toEqual(['fsrs-v1', version].sort());
    // ts-fsrs stores the desired retention by grade: 0.8 for each of the four.
    expect(policies.find((policy) => policy.schedulerPolicyVersion === version)).toMatchObject({ configuration: { desiredRetention: { 1: 0.8, 2: 0.8, 3: 0.8, 4: 0.8 } } });
    // One product policy: every current snapshot is on the new one, none left on the old.
    for (const { learner, projectId } of allProjects()) {
      for (const entry of await memoryAt(learner, projectId, await lastSeq(learner, projectId))) expect(entry.policy.schedulerPolicyVersion).toBe(version);
    }
    // A restart after the migration reinterprets nothing more.
    const settled = new Map<string, HistoryEvent[]>();
    for (const { learner, projectId } of allProjects()) settled.set(projectId, await settledHistory(learner, projectId));
    await restart();
    for (const { learner, projectId } of allProjects()) expect(storedFacts(await historyOf(learner, projectId))).toEqual(storedFacts(settled.get(projectId)!));

    // The review started before the migration and concluded after it: its shown trial, answered now, is evaluated with the policy the
    // project has when the answer is evaluated (the migrated one, the only product policy); the past observations keep theirs.
    const open = ((await ada.client.getProject(adaStarted)).exercises ?? []).find(({ phase }) => phase === 'awaiting_answer')!;
    await answer(ada, adaStarted, open.exerciseId);
    const concluded = await ada.client.getExercise(adaStarted, open.exerciseId);
    if (concluded.phase !== 'evaluated') throw new Error('not evaluated');
    expect(concluded.evidence.schedulerPolicyVersion).toBe(version);
    const latest = await memoryAt(ada, adaStarted, await lastSeq(ada, adaStarted));
    for (const entry of latest) expect(entry.policy.schedulerPolicyVersion).toBe(version);
    expect(await memoryAt(ada, adaStarted, before.get(adaStarted)!.seq)).toEqual(before.get(adaStarted)!.memory);
  }, 1_500_000);

  it('patch di libreria e nuova regola del rating: nuove versioni esplicite; interruzione e ripresa senza progetti a metà né duplicati', async () => {
    await dayThree();
    // Run alone, the configuration change of the first test is registered first, so the next build differs by the library patch only.
    const configuration = await install({ configuration: { desiredRetention: 0.8 } });
    if (configuration.memoryPolicy.status === 'registered') await waitForMigration(configuration.memoryPolicy.version);
    const evidenceBefore = new Map<string, unknown[]>();
    for (const { learner, projectId } of allProjects()) evidenceBefore.set(projectId, await evidenceFacts(learner, projectId));
    // A patch of the library alone is an effective change, registered by the update before the new build starts (its worker apart).
    const patch = await install({ configuration: { desiredRetention: 0.8 }, libraryVersion: '6.0.1' }, { withoutWorker: true });
    expect(patch.memoryPolicy).toMatchObject({ status: 'registered', rebuild: 'queued' });
    const patchVersion = patch.memoryPolicy.version;
    expect(patchVersion).not.toBe(patch.memoryPolicy.previousVersion);
    expect((await admin.getOperationalStatus()).memoryPolicy).toMatchObject({ active: patchVersion, buildPolicyRegistered: true, pendingProjects: allProjects().length });

    // Interrupted in the middle: the worker migrates the projects in id order, one transaction each. The daily plan of the first learner
    // to appear after another learner's projects is held (the advisory lock every writer of that plan takes), so the migration of that
    // project waits inside its transaction (fact and snapshots written, not committed) after the earlier ones committed. Then a crash of
    // the worker, the plan released, and the restart. (A row lock on the project would hold the worker's start as well.)
    const held = createDatabase(environment.databaseUrl, 1);
    const holder = await held.pool.connect();
    const order = (await holder.query<{ id: string }>('SELECT id FROM projects WHERE id = ANY($1::uuid[]) ORDER BY id', [allProjects().map(({ projectId }) => projectId)])).rows
      .map(({ id }) => allProjects().find(({ projectId }) => projectId === id)!);
    const heldIndex = order.findIndex(({ learner }) => learner !== order[0]!.learner);
    const { learner: heldLearner, projectId: heldProjectId } = order[heldIndex]!;
    const planLock = `review-plan:${heldLearner.accountId}`;
    // The migration of a project takes its row `FOR UPDATE SKIP LOCKED` and passes over a project another transaction holds (memory-policies.ts
    // `migrateProjectMemoryPolicy`): the starting worker's own jobs (a pool refill, an evaluation) lock project rows for a moment, so an
    // earlier project can be skipped, and the run then stops on the held plan without coming back to it. The precondition is therefore
    // read once the run waits on the held lock: when a project before the held one was skipped, that run is crashed and the worker started
    // again (its next run takes the skipped project first) until every project before the held one is migrated.
    const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    const blockedOnHolder = async () => (await holder.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))', [holderPid],
    )).rows[0]!.count;
    const migratedBefore = async () => {
      const migrated: boolean[] = [];
      for (const { learner, projectId } of order.slice(0, heldIndex)) {
        migrated.push((await migrations(learner, projectId)).some(({ data }) => data.policyVersion === patchVersion));
      }
      return migrated;
    };
    try {
      await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [planLock]);
      for (let attempt = 1; ; attempt += 1) {
        await environment.startWorker();
        await expect.poll(blockedOnHolder, { timeout: 180_000, interval: 50 }).toBeGreaterThan(0);
        const migrated = await migratedBefore();
        if (migrated.every(Boolean)) break;
        await environment.killWorkers();
        expect(attempt, `attempt ${attempt}: projects before the held one migrated ${JSON.stringify(migrated)}`).toBeLessThan(5);
      }
      // Nothing of the held learner is committed: each of its projects waits on the held plan. The run can pass over the held project
      // itself when one of the worker's own jobs locks its row (as above for the earlier ones) and then commit another learner's project
      // after it, so the count is the projects before the held one plus, at most, those of other learners.
      const migratedAtCrash: typeof order = [];
      for (const entry of order) if ((await migrations(entry.learner, entry.projectId)).some(({ data }) => data.policyVersion === patchVersion)) migratedAtCrash.push(entry);
      expect(migratedAtCrash.slice(0, heldIndex).map(({ projectId }) => projectId)).toEqual(order.slice(0, heldIndex).map(({ projectId }) => projectId));
      expect(migratedAtCrash.filter(({ learner }) => learner === heldLearner).map(({ projectId }) => projectId)).toEqual([]);
      await environment.killWorkers();
    } finally {
      await holder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [planLock]);
      holder.release();
      await held.pool.end();
    }
    // At the crash one project was in the middle of its migration and at least one other still to come or held: nothing of it is left.
    expect(heldIndex).toBeGreaterThan(0);
    expect((await migrations(heldLearner, heldProjectId)).filter(({ data }) => data.policyVersion === patchVersion)).toEqual([]);
    // Each project is either all migrated or not at all.
    for (const { learner, projectId } of allProjects()) {
      const migrated = (await migrations(learner, projectId)).filter(({ data }) => data.policyVersion === patchVersion);
      const latest = await memoryAt(learner, projectId, await lastSeq(learner, projectId));
      const versions = new Set(latest.map(({ policy }) => policy.schedulerPolicyVersion));
      expect([...versions], projectId).toEqual([migrated.length === 1 ? patchVersion : patch.memoryPolicy.previousVersion]);
      expect(migrated.length).toBeLessThanOrEqual(1);
    }
    await environment.startWorker();
    await waitForMigration(patchVersion);
    // The administrator's operational status shows the migration as counts only (F25).
    expect((await admin.getOperationalStatus()).memoryPolicy).toEqual({ active: patchVersion, buildPolicyRegistered: true, migratedProjects: allProjects().length, pendingProjects: 0 });
    // No duplicated migration, snapshot or plan version after the resume.
    for (const { learner, projectId } of allProjects()) {
      const history = await historyOf(learner, projectId);
      const migration = history.filter(({ type, data }) => type === 'memory_policy_migrated' && data.policyVersion === patchVersion);
      expect(migration.length).toBe(1);
      const atMigration = await memoryAt(learner, projectId, migration[0]!.seq);
      expect(atMigration.filter(({ eventId }) => eventId === migration[0]!.eventId).length).toBe(TARGET_IDS.length);
      for (const entry of atMigration) expect(entry.policy).toMatchObject({ schedulerPolicyVersion: patchVersion, libraryVersion: '6.0.1' });
      const planVersions = history.filter(({ type }) => type === 'review_plan_versioned').map(({ data }) => `${data.planDay}:${data.version}`);
      expect(new Set(planVersions).size).toBe(planVersions.length);
      expect(await evidenceFacts(learner, projectId)).toEqual(evidenceBefore.get(projectId));
    }
    const snapshots = (await exportOf(learners[0]!))('memory_snapshots');
    const keys = snapshots.map((record) => JSON.stringify([record.eventId, record.targetId, record.targetRevision]));
    // IPOTESI: le istantanee esportate portano `eventId`, `targetId`, `targetRevision`.
    expect(new Set(keys).size).toBe(keys.length);

    // A new rating rule: a new version; past observations are not reclassified.
    const rule = await install({ configuration: { desiredRetention: 0.8 }, libraryVersion: '6.0.1', recallRuleVersion: 'recall-rating-v2' });
    expect(rule.memoryPolicy).toMatchObject({ status: 'registered', previousVersion: patchVersion, rebuild: 'queued' });
    await waitForMigration(rule.memoryPolicy.version);
    for (const { learner, projectId } of allProjects()) {
      const facts = await evidenceFacts(learner, projectId) as { recallRuleVersion?: string }[];
      expect(facts).toEqual(evidenceBefore.get(projectId));
      for (const fact of facts) if (fact.recallRuleVersion !== undefined) expect(fact.recallRuleVersion).toBe('recall-rating-v1');
      const [migration] = (await migrations(learner, projectId)).filter(({ data }) => data.policyVersion === rule.memoryPolicy.version);
      for (const entry of await memoryAt(learner, projectId, migration!.seq)) expect(entry.policy.recallRuleVersion).toBe('recall-rating-v2');
      // The replay of the first epoch still reads its own snapshots.
      expect(await memoryAt(learner, projectId, before.get(projectId)!.seq)).toEqual(before.get(projectId)!.memory);
    }
    // A new answer after the change is rated with the new rule, through the only reconstruction path.
    const [ada] = learners as [Learner];
    const projectId = ada.projectIds[1]!;
    const exerciseId = await administeredExerciseId(ada.client, projectId, { commandId: newCommandId(), targetId: 't1' });
    await answer(ada, projectId, exerciseId);
    const fresh = await ada.client.getExercise(projectId, exerciseId);
    if (fresh.phase !== 'evaluated') throw new Error('not evaluated');
    expect(fresh.evidence.recallRuleVersion).toBe('recall-rating-v2');
    expect(fresh.evidence.schedulerPolicyVersion).toBe(rule.memoryPolicy.version);
  }, 1_500_000);
});
