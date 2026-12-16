import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase, learnerItem } from '../packages/db/src/index';
import type { ExerciseItem } from '../packages/engine/src/index';
import { solverInput as independentProblem } from '../packages/llm/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let cookie = '';
let server: Server;
let performanceId = '';
let solverInput = '';
let projectId = '';
let mode: 'keep' | 'revise' | 'hold' | 'invalid_draft' | 'invalid_final' | 'changed_target' | 'solver_fault' | 'solver_hang' | 'numeric_draft' | 'numeric_final' = 'keep';
let providerCalls: string[] = [];
let solverStarted: (() => void) | undefined;
let limitsDirectory = '';
const originalLimits = process.env.MENTAT_LIMITS_FILE;
let explicitPreparations = false;
let baseLimits: Record<string, number> = {};
const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

/** The limits file is read at each provider invocation: replacing it changes the silence limit of the next calls. */
const writeSilenceLimit = (modelSilenceMs: number) => {
  const file = join(limitsDirectory, 'limits.json');
  writeFileSync(`${file}.next`, JSON.stringify({ ...baseLimits, modelSilenceMs }));
  renameSync(`${file}.next`, file);
};

const preparationView = async (client: MentatClient, workId: string | undefined) => (await client.getProject(projectId)).exercisePreparations?.find((entry) => entry.workId === workId);
/** Waits until the preparation has left `pending` and returns its view. */
const settledPreparation = async (client: MentatClient, workId: string | undefined) => {
  await expect.poll(async () => (await preparationView(client, workId))?.status, { timeout: 90_000 }).not.toBe('pending');
  return preparationView(client, workId);
};

beforeAll(async () => {
  limitsDirectory = mkdtempSync(join(tmpdir(), 'mentat-preparation-'));
  baseLimits = JSON.parse(readFileSync('config/limits.json', 'utf8')) as Record<string, number>;
  process.env.MENTAT_LIMITS_FILE = join(limitsDirectory, 'limits.json');
  // Long enough for the solver hang of the crash test to outlast a worker start; the silence test shortens it for its own call.
  writeSilenceLimit(30_000);
  environment = await createTestEnvironment({ startWeb: true, startWorker: true });
}, 90_000);
afterAll(async () => {
  if (originalLimits === undefined) delete process.env.MENTAT_LIMITS_FILE;
  else process.env.MENTAT_LIMITS_FILE = originalLimits;
  rmSync(limitsDirectory, { recursive: true, force: true });
  await environment?.close();
  if (server) {
    const { promise, resolve } = Promise.withResolvers<void>();
    server.close(() => resolve());
    await promise;
  }
}, 30_000);

it('requires an approved roadmap before accepting exercise preparation', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'exercise@example.test', password: 'a-long-test-password', birthYear: 1990 });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  while ((await client.getProject(project.projectId)).status !== 'ready') await delay(100);
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${project.projectId}/commands/prepare_exercise`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandId: newCommandId(), targetId: 't1', level: 1 }),
  });
  expect(response.status).toBe(409);
}, 90_000);

it('gives the solver the same selection task as the learner without marking answers or explaining distractors', () => {
  const item: ExerciseItem = {
    itemId: 'multi', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
    type: 'multiple_choice', level: 1, prompt: 'Quali numeri sono pari?', estimatedDurationSeconds: 30, version: 1, status: 'draft',
    options: [{ id: 'a', text: '2', correct: true }, { id: 'b', text: '3', correct: false, distractorRationale: 'È dispari' }, { id: 'c', text: '4', correct: true }],
  };
  const task = independentProblem(item);
  expect(task).toMatchObject({ multiple: true, instruction: learnerItem(item).instruction });
  expect(task).toHaveProperty('options', expect.arrayContaining([{ id: 'a', text: '2' }, { id: 'b', text: '3' }, { id: 'c', text: '4' }]));
  const single = independentProblem({ ...item, options: item.options.slice(0, 2) });
  expect(single).toMatchObject({ multiple: false });
  expect(single).not.toHaveProperty('instruction');
});

it('prepares an item through independent solver and reports admission in snapshot and history', async () => {
  const item: { itemId: string; knowledgeTarget: string; targetRevision: string | number; memoryMeasurement: string; difficultyBand: string; level: number; type: string; prompt: string; options: { id: string; text: string; correct: boolean }[]; estimatedDurationSeconds: number; version: number; status: string } = { itemId: 'item1', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: 'Quale join mantiene tutte le righe a sinistra?', options: [{ id: 'a', text: 'LEFT JOIN', correct: true }, { id: 'b', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 30, version: 1, status: 'draft' };
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const name = input.tools[0]!.function.name;
      const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; draft?: typeof item } : {};
      const draft = preparation.draft ?? item;
      providerCalls.push(name);
      if (name === 'submit_solver_feedback' && mode === 'solver_hang') { solverStarted?.(); return; }
      if (name === 'submit_solver_feedback' && mode === 'solver_fault') {
        response.writeHead(500, { 'content-type': 'application/json' }); response.end('{"error":"unavailable"}'); return;
      }
      let output: unknown;
      if (name === 'propose_roadmap') output = {
        version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }, { id: 't2', conceptId: 'joins', revision: 'r1', statement: 'Scrivere una join', requiredLevel: 3 }, { id: 't3', conceptId: 'joins', revision: 'r1', statement: 'Scegliere una join', requiredLevel: 3 }],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      };
      else if (name === 'submit_exercise_draft') {
        const generated = { ...item, targetRevision: mode === 'numeric_draft' ? 1 : '1', itemId: explicitPreparations && mode === 'keep' ? 'item1' : preparation.itemId! };
        output = { item: mode === 'invalid_draft' ? { ...generated, estimatedDurationSeconds: 0 } : generated };
      }
      else if (name === 'submit_solver_feedback') { solverInput = body; output = { answer: 'INNER JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }; }
      else output = { decision: mode === 'revise' || mode === 'changed_target' ? 'revise' : 'keep', rationale: 'Il risolutore ha confuso inner e left join.', unresolvedSubstantialIssue: mode === 'hold', item: mode === 'numeric_draft' ? { ...draft, targetRevision: '1' } : mode === 'numeric_final' ? { ...draft, targetRevision: 1 } : mode === 'invalid_final' ? { ...draft, estimatedDurationSeconds: 0 } : mode === 'changed_target' ? { ...draft, knowledgeTarget: 't2' } : mode === 'revise' ? { ...draft, prompt: 'Nella tabella A, quale join mantiene tutte le righe a sinistra?' } : draft };
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Provider not listening');
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  projectId = project.projectId;
  while ((await client.getProject(project.projectId)).status !== 'ready') await delay(100);
  performanceId = crypto.randomUUID();
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(project.projectId)).roadmap?.status, { timeout: 90_000 }).toBe('proposed');
  let snapshot = await client.getProject(project.projectId);
  await client.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: snapshot.roadmap!.version });
  // The pool preparations scheduled by the approval take the ids they are given: they must be over before the explicit ones start.
  await expect.poll(async () => {
    const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
    return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
  }, { timeout: 90_000 }).toBe(true);
  explicitPreparations = true;
  const beforePreparation = await client.getProject(project.projectId);
  const command = { commandId: newCommandId(), targetId: 't1', level: 1 as const };
  const receipt = await client.prepareExercise(project.projectId, command);
  expect(await client.prepareExercise(project.projectId, command)).toEqual(receipt);
  expect(receipt.status).toBe('accepted');
  await settledPreparation(client, receipt.workId);
  snapshot = await client.getProject(project.projectId);
  expect(snapshot.exercisePreparations?.find((entry) => entry.workId === receipt.workId)).toMatchObject({ status: 'admitted', targetRevision: '1', itemId: 'item1' });
  expect(snapshot.focus).toEqual(beforePreparation.focus);
  expect(snapshot.roadmap).toEqual(beforePreparation.roadmap);
  expect(solverInput).not.toContain('correct');
  expect(solverInput).not.toContain('referenceAnswer');
  const history = await client.getProjectEventHistory(project.projectId);
  expect(history.events.some(({ type }) => type === 'exercise_preparation_completed')).toBe(true);
  const controller = new AbortController();
  const stream = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/events?after=${receipt.seq - 1}&protocol=1`, { signal: controller.signal });
  const reader = stream.body!.getReader();
  let text = '';
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    while (!text.includes('event: exercise_preparation_completed')) {
      const next = await reader.read();
      if (next.done) break;
      text += new TextDecoder().decode(next.value);
    }
  } finally { clearTimeout(timer); controller.abort(); await reader.cancel().catch(() => undefined); }
  expect(text).toContain('event: exercise_preparation_accepted');
  expect(text).toContain('event: exercise_preparation_completed');
  const database = createDatabase(environment.databaseUrl);
  try {
    const trace = await database.pool.query('SELECT draft, solver_input, solver_feedback, decision, final_item, initial_checks, final_checks FROM exercise_preparations WHERE work_id = $1', [receipt.workId]);
    expect(trace.rows[0]).toMatchObject({ draft: { status: 'draft' }, solver_feedback: { answer: 'INNER JOIN' }, decision: { decision: 'keep' }, final_item: { status: 'validated', estimatedDurationSeconds: 30 }, initial_checks: { valid: true }, final_checks: { valid: true } });
    const calls = await database.pool.query('SELECT role, cost_provenance FROM provider_attempts WHERE exercise_preparation_work_id = $1 ORDER BY attempt_number', [receipt.workId]);
    expect(calls.rows.map(({ role }) => role)).toEqual(['exercise_generator', 'solver', 'exercise_generator']);
    expect(calls.rows.every(({ cost_provenance }) => typeof cost_provenance === 'string')).toBe(true);
    const evidence = await database.pool.query('SELECT id FROM exercise_evidences WHERE project_id = $1', [projectId]);
    expect(evidence.rows).toHaveLength(0);
  } finally { await database.pool.end(); }
}, 180_000);

// A generated item whose id is already admitted in the project is refused with `duplicate_item_id`: the generator receives the id to use
// with each request, and only an answer that returns it is admitted.
it('refuses a preparation that returns an id already admitted, and admits one that returns the id it was given', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  mode = 'keep';
  const duplicate = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
  expect(await settledPreparation(client, duplicate.workId)).toMatchObject({ status: 'failed', failure: 'duplicate_item_id', itemId: null });
  explicitPreparations = false;
  const own = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
  const admitted = await settledPreparation(client, own.workId);
  expect(admitted?.status).toBe('admitted');
  expect(admitted?.itemId).not.toBe('item1');
}, 120_000);

it('admits equivalent numeric and string target revisions in either direction', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  for (const scenario of ['numeric_draft', 'numeric_final'] as const) {
    mode = scenario;
    const receipt = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    const view = await settledPreparation(client, receipt.workId);
    expect(view?.status).toBe('admitted');
  }
}, 180_000);

// L3POOL: a provider fault is repeated once in the same preparation (a solver that keeps failing is called twice); an invalid output never.
it('holds unresolved problems, never retries invalid drafts or invalid finals, and repeats a solver fault once', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  for (const scenario of ['revise', 'hold', 'invalid_draft', 'invalid_final', 'changed_target', 'solver_fault'] as const) {
    mode = scenario;
    providerCalls = [];
    const receipt = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    const view = await settledPreparation(client, receipt.workId);
    expect(view?.status).toBe(scenario === 'revise' ? 'admitted' : scenario === 'hold' ? 'hold' : 'failed');
    const events = (await client.getProjectEventHistory(projectId)).events;
    const terminal = events.find((event) => event.refs.workId === receipt.workId && (event.type === 'exercise_preparation_completed' || event.type === 'exercise_preparation_failed'));
    expect(terminal?.type).toBe(scenario === 'revise' || scenario === 'hold' ? 'exercise_preparation_completed' : 'exercise_preparation_failed');
    expect(terminal?.data).toMatchObject({ exercisePreparations: expect.arrayContaining([expect.objectContaining({ workId: receipt.workId, status: view?.status })]) });
    expect(providerCalls.filter((name) => name === 'submit_solver_feedback')).toHaveLength(scenario === 'invalid_draft' ? 0 : scenario === 'solver_fault' ? 2 : 1);
    expect(providerCalls.filter((name) => name === 'submit_exercise_draft')).toHaveLength(1);
    expect(providerCalls.filter((name) => name === 'submit_exercise_decision')).toHaveLength(scenario === 'invalid_draft' || scenario === 'solver_fault' ? 0 : 1);
  }
}, 180_000);

it('applies the configured silence timeout to preparation calls', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  mode = 'solver_hang';
  writeSilenceLimit(2_000);
  try {
    const receipt = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    expect((await settledPreparation(client, receipt.workId))?.status).toBe('failed');
  } finally { writeSilenceLimit(30_000); }
}, 120_000);

it('does not repeat a solver invocation whose result became uncertain after a worker crash', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  mode = 'solver_hang';
  providerCalls = [];
  const started = Promise.withResolvers<void>();
  solverStarted = started.resolve;
  const receipt = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
  await started.promise;
  await environment.startWorker();
  expect((await preparationView(client, receipt.workId))?.status).toBe('pending');
  expect(providerCalls.filter((name) => name === 'submit_solver_feedback')).toHaveLength(1);
  await environment.killWorkers();
  solverStarted = undefined;
  await environment.startWorker();
  expect((await settledPreparation(client, receipt.workId))?.status).toBe('failed');
  expect(providerCalls.filter((name) => name === 'submit_solver_feedback')).toHaveLength(1);
  expect(providerCalls.filter((name) => name === 'submit_exercise_decision')).toHaveLength(0);
}, 120_000);

it('rejects a configuration that uses the same model for generator and solver', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  await client.configureModel({ role: 'solver', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'generator', endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  mode = 'keep';
  providerCalls = [];
  const receipt = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
  expect(await settledPreparation(client, receipt.workId)).toMatchObject({ status: 'failed', failure: 'independent_models_required' });
  expect(providerCalls).toEqual([]);
}, 90_000);
