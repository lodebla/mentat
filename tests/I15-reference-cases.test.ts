// I15: the paths of the reference queue the acceptance does not walk, with Postgres, web, worker, a controlled provider and a Content
// collector: another learner's case authorized only by a live Content copy under a current consent, the learner's own view of the status,
// the operator commands repeated, the published set checked again when a verification runs, a reference case the provider refuses, a
// model already unsuitable, and an erasure that leaves no quote of the learner's answer anywhere.
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

type Account = { email: string; password: string; cookie: string; client: MentatClient; accountId?: string };
type Study = { projectId: string; sessionId: string };
type Candidate = {
  caseId: string; source: string; status: string; domain: string | null; expectedOutcome: string | null; exclusion: string | null;
  provenance: { exerciseId?: string; contentCopyId?: string; authorization: { kind: string; granted: boolean } };
  material: unknown;
};
type ReferenceCaseResult = { caseId: string; status: string; reason?: string; reviewerOutcome: string | null };
type Verification = {
  status: string; classification: string | null; referenceSet: { setId: string; version: number } | null;
  referenceResults: { caseCount: number; evaluatedCases: number; unavailableCases: number; notRunCases: number; erasedCases: number; cases: ReferenceCaseResult[] } | null;
};
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };

const performanceId = crypto.randomUUID();
const CATEGORIES = ['concise_correct', 'paraphrase', 'fluent_wrong', 'conceptual_error', 'pass_partial_boundary', 'manipulation'];
const MARKER_COPIED = 'LEARNER-COPIATO-9d41';
const MARKER_PRIVATE = 'LEARNER-PRIVATO-5be2';
const MARKER_REFUSED = 'CASO-RIFIUTATO-400';
let environment: TestEnvironment;
let database: DatabaseConnection;
let reviewerMode: 'tool' | 'text' = 'tool';
const tutorQueue: object[] = [];
const reviewerRequests: string[] = [];

const account = (email: string, password: string): Account => ({ email, password, cookie: '', client: undefined as unknown as MentatClient });
const admin = account('i15r-admin@example.test', 'a-long-i15r-admin-password');
const learner = account('i15r-learner@example.test', 'a-long-i15r-learner-password');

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

function stream(response: ServerResponse, model: string, delta: object, finish: string): void {
  const chunk = (body: object, reason: string | null) => `data: ${JSON.stringify({ id: 'i15r', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: body, finish_reason: reason }] })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(chunk(delta, null));
  response.write(chunk({}, finish));
  response.end('data: [DONE]\n\n');
}

function streamCall(response: ServerResponse, model: string, name: string, args: unknown): void {
  stream(response, model, { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls');
}

const openItem = (itemId: string) => ({
  itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
  level: 2, type: 'open_short', prompt: `Scenario ${itemId}: spiega perché un ordine ha un solo cliente.`, referenceAnswer: 'La chiave del cliente.',
  evaluation: { criteria: [{ id: 'c1', text: 'Parla della chiave del cliente', measurement: 'recall' }, { id: 'c2', text: 'Dice che il cliente è uno solo', measurement: 'recall' }] },
  estimatedDurationSeconds: 60, version: 1, status: 'draft',
});

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    const tool = input.tools[0]!.function.name;
    const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
    const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
    if (input.model === 'tutor') {
      const next = (tutorQueue.shift() ?? { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } } }) as { name: string; args: object };
      streamCall(response, input.model, next.name, next.args);
    } else if (input.model === 'reviewer') {
      reviewerRequests.push(body);
      // A provider filter refusing one reference case; then a model that never calls the verdict tool (unsuitable).
      if (body.includes(MARKER_REFUSED)) response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'content filtered' } }));
      else if (reviewerMode === 'text') stream(response, input.model, { content: 'Va bene.' }, 'stop');
      else {
        // The verdict quotes the learner's own words, as a real Reviewer does.
        const quote = [MARKER_COPIED, MARKER_PRIVATE].find((marker) => body.includes(marker)) ?? 'chiave del cliente';
        streamCall(response, input.model, tool, { criteria: [{ id: 'c1', met: true, quote }, { id: 'c2', met: true, quote: 'una sola' }], misconceptions: [], flags: [] });
      }
    } else if (tool === 'propose_roadmap') {
      streamCall(response, input.model, tool, {
        version: '1',
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      });
    } else if (tool === 'submit_exercise_draft') {
      streamCall(response, input.model, tool, { item: openItem((JSON.parse(text) as { itemId: string }).itemId) });
    } else if (tool === 'submit_exercise_decision') {
      streamCall(response, input.model, tool, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(text) as { draft?: object }).draft });
    } else if (tool === 'submit_solver_feedback') {
      streamCall(response, input.model, tool, { answer: 'La chiave del cliente', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
    } else {
      response.writeHead(500).end();
    }
  });
});

// The Content collector of the declared destination: it accepts whatever it receives.
const collector = createServer((request, response) => {
  request.resume();
  request.on('end', () => response.writeHead(200, { 'content-type': 'application/json' }).end('{}'));
});

const cli = async <T>(args: string[]): Promise<T> => JSON.parse(await environment.runCli(['reference-cases', ...args])) as T;
const candidates = () => cli<Candidate[]>(['candidates']);
const label = (caseId: string, labeler: string, category: string) => cli<{ status: string; humanOutcome: string }>(['label', '--input-json', JSON.stringify({
  caseId, labeler, category, validation: { question: true, criteria: true, referenceAnswer: true }, criteria: [{ id: 'c1', met: true }, { id: 'c2', met: true }],
})]);
const preparedInput = (answer: string, category: string, criteria = [{ id: 'c1', text: 'Chiave' }, { id: 'c2', text: 'Uno solo' }]) => JSON.stringify({
  question: 'Perché un ordine ha un solo cliente?', criteria, referenceAnswer: 'La chiave del cliente.', answer, category,
});
const addPrepared = (answer: string, category: string) => cli<Candidate>(['add-prepared', '--input-json', preparedInput(answer, category)]);

async function study(owner: Account, topic: string): Promise<Study> {
  const { projectId } = await owner.client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await owner.client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
  await owner.client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await owner.client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await owner.client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await owner.client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await owner.client.getProject(projectId)).roadmap!.version });
  await expect.poll(async () => {
    const preparations = (await owner.client.getProject(projectId)).exercisePreparations ?? [];
    return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
  }, { timeout: 90_000 }).toBe(true);
  const sessionId = (await owner.client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
  // The cases are open L2 answers: the L1 pass is seeded, so the Tutor's exercise on t1 is at level 2.
  await seedStudyPass(environment.databaseUrl, { projectId, targetId: 't1' });
  return { projectId, sessionId };
}

async function answeredExercise(owner: Account, { projectId, sessionId }: Study, marker: string): Promise<string> {
  const known = ((await owner.client.getProject(projectId)).exercises ?? []).map(({ exerciseId }) => exerciseId);
  tutorQueue.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } });
  if (known.length === 0) await owner.client.startTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
  else await owner.client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Un’altra prova.' });
  const fresh = async () => ((await owner.client.getProject(projectId)).exercises ?? []).find(({ exerciseId }) => !known.includes(exerciseId))?.exerciseId;
  await expect.poll(fresh, { timeout: 60_000 }).toBeTruthy();
  const exerciseId = (await fresh())!;
  await owner.client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: `Ogni ordine ha una sola chiave del cliente ${marker}` } } });
  await expect.poll(async () => (await owner.client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await owner.client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  await expect.poll(async () => (await owner.client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
  // The Tutor's turn on the outcome takes the next scripted step: the next exercise waits until it is over.
  await expect.poll(async () => (await owner.client.getProject(projectId)).conversation?.status, { timeout: 120_000 }).toBe('idle');
  return exerciseId;
}

const referenceStatus = async (owner: Account, projectId: string, exerciseId: string) =>
  ((await owner.client.getExercise(projectId, exerciseId)) as unknown as { contestation: { referenceStatus: string } }).contestation.referenceStatus;

/** An approved Reviewer verification, until it concludes; with the requests the Reviewer received meanwhile. */
async function verify(): Promise<{ verification: Verification; requests: string[] }> {
  const before = reviewerRequests.length;
  const receipt = await admin.client.verifyModel({ role: 'reviewer', approved: true });
  await expect.poll(async () => (await admin.client.getModelVerification(receipt.verificationId)).completedAt, { timeout: 240_000 }).not.toBeNull();
  return { verification: await admin.client.getModelVerification(receipt.verificationId) as unknown as Verification, requests: reviewerRequests.slice(before) };
}

/** Every table whose rows, cast to text, hold the marker. */
async function tablesHolding(marker: string): Promise<string[]> {
  const tables = await database.pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1");
  const hits: string[] = [];
  for (const { table_name: table } of tables.rows) {
    const found = await database.pool.query(`SELECT 1 FROM "${table}" t WHERE t::text LIKE $1 LIMIT 1`, [`%${marker}%`]);
    if (found.rowCount) hits.push(table);
  }
  return hits;
}

describe('I15 reference cases: authorization, independence, repeated commands and erasure', () => {
  beforeAll(async () => {
    for (const server of [provider, collector]) {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    }
    const providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
    environment = await createTestEnvironment({
      startWeb: true, startWorker: true,
      telemetryDestination: `http://127.0.0.1:${(collector.address() as AddressInfo).port}`,
      limits: { contentTelemetryIntervalSeconds: 1 },
    });
    database = createDatabase(environment.databaseUrl);
    connect(admin);
    await admin.client.bootstrap({ code: await createBootstrapCode(environment), email: admin.email, password: admin.password, birthYear: 1985 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await admin.client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    // The instance allows Content; the administrator does not send their own.
    await admin.client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: true } });
    learner.accountId = (await admin.client.createAccount({ email: learner.email, password: learner.password, birthYear: 1990 })).accountId;
    connect(learner);
    await learner.client.login({ identifier: learner.email, password: learner.password });
    for (const each of [admin, learner]) {
      for (const disclosure of await each.client.getProviderDisclosures()) await each.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    for (const server of [provider, collector]) {
      if (!server.listening) continue;
      server.closeAllConnections();
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  }, 60_000);

  it('repeats the operator commands without duplicates, refuses unusable cases with readable Italian errors', async () => {
    // The operator's own verdict is sampled once per seed.
    const own = await study(admin, 'Verdetti del titolare');
    const ownExercise = await answeredExercise(admin, own, 'TITOLARE');
    const first = await cli<{ added: Candidate[] }>(['sample', '--size', '5', '--seed', 'seme-1']);
    expect(first.added.map(({ provenance }) => provenance.exerciseId)).toEqual([ownExercise]);
    const again = await cli<{ added: Candidate[] }>(['sample', '--size', '5', '--seed', 'seme-1']);
    expect(again.added.map(({ caseId }) => caseId)).toEqual(first.added.map(({ caseId }) => caseId));
    expect((await candidates()).filter(({ provenance }) => provenance.exerciseId === ownExercise)).toHaveLength(1);

    // The same prepared case is admitted once.
    const prepared = await addPrepared('Risposta ripetuta', 'paraphrase');
    expect((await addPrepared('Risposta ripetuta', 'paraphrase')).caseId).toBe(prepared.caseId);
    const withDomain = (domain: string) => environment.runCli(['reference-cases', 'add-prepared', '--input-json',
      JSON.stringify({ ...JSON.parse(preparedInput('Risposta ripetuta', 'paraphrase')), domain })]);
    await expect(withDomain('inserisci testo arbitrario')).rejects.toThrow(/Disciplina sconosciuta/);
    await expect(withDomain('programming')).rejects.toThrow(/classificazione diversa/);
    expect(prepared.domain).toBeNull();
    const classified = await cli<Candidate>(['add-prepared', '--input-json', JSON.stringify({
      ...JSON.parse(preparedInput('Esempio classificato', 'paraphrase')), domain: 'programming',
    })]);
    expect(classified).toMatchObject({ domain: 'programming', status: 'awaiting_human_review', expectedOutcome: null });
    expect((await candidates()).find(({ caseId }) => caseId === classified.caseId)).toMatchObject({ domain: 'programming', expectedOutcome: null });
    // As many criteria as a Reviewer verdict may have: two to four.
    for (const criteria of [[{ id: 'c1', text: 'Uno' }], ['c1', 'c2', 'c3', 'c4', 'c5'].map((id) => ({ id, text: id }))]) {
      await expect(environment.runCli(['reference-cases', 'add-prepared', '--input-json', preparedInput('Troppi o pochi criteri', 'paraphrase', criteria)])).rejects.toThrow(/da 2 a 4 criteri/);
    }
    // A labeler name beyond the limit is a readable error, not a database one.
    await expect(label(prepared.caseId, 'x'.repeat(121), 'paraphrase')).rejects.toThrow(/120 caratteri/);
    await expect(environment.runCli(['reference-cases', 'add-prepared', '--input-json', '{'])).rejects.toThrow(/JSON valido/);
    await expect(environment.runCli(['reference-cases', 'sconosciuto'])).rejects.toThrow(/Uso: mentat reference-cases/);
  }, 600_000);

  it('uses another learner’s case only while a live Content copy and a current consent allow it, and leaves no quote after an erasure', async () => {
    const learnerStudy = await study(learner, 'Casi di un learner');
    const privateExercise = await answeredExercise(learner, learnerStudy, MARKER_PRIVATE);
    const copiedExercise = await answeredExercise(learner, learnerStudy, MARKER_COPIED);
    // Contested before any consent: its texts never leave, so it can never be labeled, and the learner is not told it waits for one.
    await learner.client.contestEvaluation(learnerStudy.projectId, { commandId: newCommandId(), exerciseId: privateExercise, reason: 'Motivo privato' });
    expect(await referenceStatus(learner, learnerStudy.projectId, privateExercise)).toBe('excluded');
    // Contested with the Content consent: the Content level copies it.
    await learner.client.saveTelemetryPreferences({ account: { quality: false, content: true } });
    await learner.client.contestEvaluation(learnerStudy.projectId, { commandId: newCommandId(), exerciseId: copiedExercise, reason: 'Motivo condiviso' });
    await expect.poll(async () => (await database.pool.query(
      `SELECT 1 FROM content_telemetry_copies c JOIN evidence_contestations k ON k.event_id = c.source_id
       WHERE c.source_kind = 'contestation' AND c.record IS NOT NULL AND k.exercise_id = $1`, [copiedExercise])).rowCount, { timeout: 60_000 }).toBe(1);
    expect(await referenceStatus(learner, learnerStudy.projectId, copiedExercise)).toBe('awaiting_human_review');

    const queue = await candidates();
    const copied = queue.find((entry) => entry.provenance.exerciseId === copiedExercise)!;
    const unshared = queue.find((entry) => entry.provenance.exerciseId === privateExercise)!;
    expect(copied).toMatchObject({ material: null, provenance: { contentCopyId: expect.any(String), authorization: { kind: 'content_consent', granted: true } } });
    expect(unshared).toMatchObject({ material: null, provenance: { authorization: { kind: 'content_consent', granted: false } } });
    for (const marker of [MARKER_COPIED, MARKER_PRIVATE, 'Motivo privato', 'Motivo condiviso']) expect(JSON.stringify(queue)).not.toContain(marker);
    await expect(label(unshared.caseId, 'esperta', 'concise_correct')).rejects.toThrow(/livello Contenuti/);
    await expect(label(copied.caseId, 'esperta', 'concise_correct')).resolves.toMatchObject({ status: 'validated', humanOutcome: 'pass' });
    expect(await referenceStatus(learner, learnerStudy.projectId, copiedExercise)).toBe('validated');

    // A labeler declared prompt author afterwards does not make a reference.
    const late = await addPrepared('CASOREF di chi scriverà il prompt', 'paraphrase');
    await label(late.caseId, 'scrittore-tardivo', 'paraphrase');
    await environment.runCli(['reference-cases', 'set-prompt-author', '--person', 'Scrittore-Tardivo']);
    const others: string[] = [];
    for (const category of CATEGORIES) {
      const prepared = await addPrepared(`CASOREF ${category}`, category);
      await label(prepared.caseId, 'esperta', category);
      others.push(prepared.caseId);
    }
    // The provider refuses the last case of the set.
    const refused = await addPrepared(`CASOREF ${MARKER_REFUSED}`, 'manipulation');
    await label(refused.caseId, 'esperta', 'manipulation');
    const published = await cli<{ setId: string; version: number; caseIds: string[] }>(['publish']);
    expect([...published.caseIds].sort()).toEqual([copied.caseId, ...others, refused.caseId].sort());
    // Publishing again without changes keeps the version.
    expect(await cli(['publish'])).toMatchObject({ setId: published.setId, version: published.version });

    // A refused reference case never makes the Reviewer's verification fail: the author's checks classify the role.
    const withConsent = await verify();
    expect(withConsent.verification.status).not.toBe('configuration_error');
    expect(withConsent.verification.classification).not.toBeNull();
    const firstCases = new Map(withConsent.verification.referenceResults!.cases.map((entry) => [entry.caseId, entry]));
    expect(firstCases.get(copied.caseId)).toMatchObject({ status: 'evaluated', reviewerOutcome: 'pass' });
    expect(firstCases.get(refused.caseId)).toMatchObject({ status: 'unevaluable' });
    expect(withConsent.requests.some((request) => request.includes(MARKER_COPIED))).toBe(true);

    // Consent revoked: the published set is checked again and the case is never sent.
    await learner.client.saveTelemetryPreferences({ account: { quality: false, content: false } });
    const revoked = await verify();
    expect(revoked.requests.some((request) => request.includes(MARKER_COPIED))).toBe(false);
    expect(revoked.verification.referenceResults!.cases.find(({ caseId }) => caseId === copied.caseId)).toMatchObject({ status: 'unavailable', reason: 'no_authorization' });
    expect(revoked.verification.referenceResults!.unavailableCases).toBeGreaterThanOrEqual(1);
    expect(revoked.verification.referenceResults!.erasedCases).toBe(0);

    // Erasing the project leaves no quote of the learner's answers in any table, the verification attempts included.
    await environment.runCli(['erase', '--project', learnerStudy.projectId]);
    for (const marker of [MARKER_COPIED, MARKER_PRIVATE]) expect(await tablesHolding(marker)).toEqual([]);
    expect((await candidates()).map(({ caseId }) => caseId)).not.toContain(copied.caseId);

    // A model already unsuitable spends no invocation on the reference cases.
    reviewerMode = 'text';
    const unsuitable = await verify();
    reviewerMode = 'tool';
    expect(unsuitable.verification.classification).toBe('unsuitable');
    expect(unsuitable.requests.some((request) => request.includes('CASOREF'))).toBe(false);
    expect(unsuitable.verification.referenceResults).toMatchObject({ evaluatedCases: 0, notRunCases: published.caseIds.length - 1 });
  }, 1_200_000);
});
