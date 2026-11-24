// I15: the paths of the reference queue the acceptance does not walk, with Postgres, web, worker and a controlled provider:
// another learner's case authorized through a Content copy, a labeler declared prompt author after labeling, the learner's own view of
// the status, and an erasure that removes the case from the queue and from the published set.
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Account = { email: string; password: string; cookie: string; client: MentatClient; accountId?: string };
type Candidate = {
  caseId: string; source: string; status: string; expectedOutcome: string | null; exclusion: string | null;
  provenance: { exerciseId?: string; contentCopyId?: string; authorization: { kind: string; granted: boolean } };
  material: unknown;
};
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };

const performanceId = crypto.randomUUID();
const CATEGORIES = ['concise_correct', 'paraphrase', 'fluent_wrong', 'conceptual_error', 'pass_partial_boundary', 'manipulation'];
let environment: TestEnvironment;
let database: DatabaseConnection;
const tutorQueue: object[] = [];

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

function streamCall(response: ServerResponse, model: string, name: string, args: unknown): void {
  const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'i15r', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, null));
  response.write(chunk({}, 'tool_calls'));
  response.end('data: [DONE]\n\n');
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
      streamCall(response, input.model, tool, { criteria: [{ id: 'c1', met: true, quote: 'chiave del cliente' }, { id: 'c2', met: true, quote: 'una sola' }], misconceptions: [], flags: [] });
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

const cli = async <T>(args: string[]): Promise<T> => JSON.parse(await environment.runCli(['reference-cases', ...args])) as T;
const candidates = () => cli<Candidate[]>(['candidates']);
const label = (caseId: string, labeler: string, category: string) => cli<{ status: string; humanOutcome: string }>(['label', '--input-json', JSON.stringify({
  caseId, labeler, category, validation: { question: true, criteria: true, referenceAnswer: true }, criteria: [{ id: 'c1', met: true }, { id: 'c2', met: true }],
})]);
const addPrepared = (category: string) => cli<Candidate>(['add-prepared', '--input-json', JSON.stringify({
  question: 'Perché un ordine ha un solo cliente?', criteria: [{ id: 'c1', text: 'Chiave' }, { id: 'c2', text: 'Uno solo' }],
  referenceAnswer: 'La chiave del cliente.', answer: `Risposta ${category}`, category,
})]);

async function study(owner: Account, topic: string): Promise<{ projectId: string; sessionId: string }> {
  const { projectId } = await owner.client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await owner.client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  await owner.client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await owner.client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await owner.client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await owner.client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await owner.client.getProject(projectId)).roadmap!.version });
  await expect.poll(async () => {
    const preparations = (await owner.client.getProject(projectId)).exercisePreparations ?? [];
    return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
  }, { timeout: 90_000 }).toBe(true);
  const sessionId = (await owner.client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
  return { projectId, sessionId };
}

async function answeredExercise(owner: Account, { projectId, sessionId }: { projectId: string; sessionId: string }, first: boolean): Promise<string> {
  const known = ((await owner.client.getProject(projectId)).exercises ?? []).map(({ exerciseId }) => exerciseId);
  tutorQueue.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 2, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
  if (first) await owner.client.startTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
  else await owner.client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Un’altra prova.' });
  const fresh = async () => ((await owner.client.getProject(projectId)).exercises ?? []).find(({ exerciseId }) => !known.includes(exerciseId))?.exerciseId;
  await expect.poll(fresh, { timeout: 60_000 }).toBeTruthy();
  const exerciseId = (await fresh())!;
  await owner.client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: 'Ogni ordine ha una sola chiave del cliente' } } });
  await expect.poll(async () => (await owner.client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await owner.client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  await expect.poll(async () => (await owner.client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
  return exerciseId;
}

describe('I15 reference cases: authorization, independence and erasure', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    database = createDatabase(environment.databaseUrl);
    connect(admin);
    await admin.client.bootstrap({ code: await createBootstrapCode(environment), email: admin.email, password: admin.password, birthYear: 1985 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await admin.client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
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
    if (provider.listening) { provider.closeAllConnections(); const closed = once(provider, 'close'); provider.close(); await closed; }
  }, 60_000);

  it('authorizes another learner’s case only through a Content copy, never shows its texts, and loses it with an erasure', async () => {
    const learnerStudy = await study(learner, 'Casi di un learner');
    const withCopy = await answeredExercise(learner, learnerStudy, true);
    const withoutCopy = await answeredExercise(learner, learnerStudy, false);
    for (const exerciseId of [withCopy, withoutCopy]) {
      await learner.client.contestEvaluation(learnerStudy.projectId, { commandId: newCommandId(), exerciseId, reason: 'Motivo del learner' });
    }
    // The Content level (I13) copied the first contestation: its texts left with the learner's consent.
    const copyId = crypto.randomUUID();
    await database.pool.query(
      `INSERT INTO content_telemetry_copies (id, account_id, project_id, session_id, source_kind, source_id, source_seq, category, record, collected_at, expires_at)
       SELECT $1, $2, k.project_id, NULL, 'contestation', k.event_id, k.content_seq, 'contestation', '{}'::jsonb, now(), now() + interval '90 days'
       FROM evidence_contestations k WHERE k.exercise_id = $3`,
      [copyId, learner.accountId, withCopy],
    );

    const queue = await candidates();
    const authorized = queue.find((entry) => entry.provenance.exerciseId === withCopy)!;
    const unauthorized = queue.find((entry) => entry.provenance.exerciseId === withoutCopy)!;
    expect(authorized).toMatchObject({ source: 'contestation', material: null, provenance: { contentCopyId: copyId, authorization: { kind: 'content_consent', granted: true } } });
    expect(unauthorized).toMatchObject({ source: 'contestation', material: null, provenance: { authorization: { kind: 'content_consent', granted: false } } });
    expect(JSON.stringify(queue)).not.toContain('Motivo del learner');
    expect(JSON.stringify(queue)).not.toContain('Ogni ordine ha una sola chiave');

    // A case whose texts never left cannot be labeled; the authorized one can, and the learner sees where it stands.
    await expect(label(unauthorized.caseId, 'esperta', 'concise_correct')).rejects.toThrow();
    await expect(label(authorized.caseId, 'esperta', 'concise_correct')).resolves.toMatchObject({ status: 'validated', humanOutcome: 'pass' });
    const view = await learner.client.getExercise(learnerStudy.projectId, withCopy) as unknown as { contestation: { referenceStatus: string } };
    expect(view.contestation.referenceStatus).toBe('validated');

    // A labeler declared prompt author afterwards does not make a reference.
    const late = await addPrepared('paraphrase');
    await label(late.caseId, 'scrittore-tardivo', 'paraphrase');
    await environment.runCli(['reference-cases', 'set-prompt-author', '--person', 'Scrittore-Tardivo']);
    const others: string[] = [];
    for (const category of CATEGORIES) {
      const prepared = await addPrepared(category);
      await label(prepared.caseId, 'esperta', category);
      others.push(prepared.caseId);
    }
    const published = await cli<{ setId: string; caseIds: string[] }>(['publish']);
    expect([...published.caseIds].sort()).toEqual([authorized.caseId, ...others].sort());

    // Erasing the learner's project removes the case from the queue and from the set; the author's cases stay.
    await environment.runCli(['erase', '--project', learnerStudy.projectId]);
    expect((await candidates()).map(({ caseId }) => caseId)).not.toEqual(expect.arrayContaining([authorized.caseId]));
    const kept = await database.pool.query<{ case_id: string }>('SELECT case_id FROM reference_set_cases WHERE set_id = $1', [published.setId]);
    expect(kept.rows.map(({ case_id: caseId }) => caseId).sort()).toEqual([...others].sort());
  }, 900_000);
});
