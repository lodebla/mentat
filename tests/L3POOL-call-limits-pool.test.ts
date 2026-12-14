// L3POOL: a Generator call that hangs is stopped by the code and repeated in the same preparation; the pool prepares the active node
// first. Public API (commands, project snapshot) with a controlled provider, one worker place, and the trace of the invocations.
// The limits are the configured ones, shortened at the system boundary as for the silence ceiling (E04, E10): no test waits for 90 or
// 180 s, and the worker runs as in production.
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import type { ProjectSnapshot } from '../packages/contract/src/index';

const originalLimits = process.env.MENTAT_LIMITS_FILE;
const limitsDirectory = mkdtempSync(join(tmpdir(), 'mentat-l3pool-'));
/**
 * The limits file is read at each provider invocation: replacing it changes the limits of the next calls. One worker place, so the
 * order in which the queue hands out the pool is the order of the provider calls; the call limits stay those of production until the
 * tests of the limits shorten them.
 */
const writeLimits = (overrides: Record<string, number> = {}) => {
  const file = join(limitsDirectory, 'limits.json');
  writeFileSync(`${file}.next`, JSON.stringify({ ...JSON.parse(readFileSync('config/limits.json', 'utf8')) as object, workerConcurrency: 1, workerInteractiveReserved: 0, ...overrides }));
  renameSync(`${file}.next`, file);
};
const SHORT_CALL_LIMITS = { modelFirstContentMs: 1_500, modelTotalMs: 3_000 };
/** `expect.poll` is not available in `beforeAll`: the setup waits for the project on its own, for at most 90 s. */
async function projectReaches(ready: (snapshot: ProjectSnapshot) => boolean): Promise<void> {
  for (let attempt = 0; attempt < 900; attempt += 1) {
    if (ready(await client.getProject(projectId))) return;
    await delay(100);
  }
  throw new Error('The project did not reach the expected state.');
}

let environment: TestEnvironment;
let database: DatabaseConnection;
let server: Server;
let client: MentatClient;
let cookie = '';
let projectId = '';
const performanceId = crypto.randomUUID();

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

let sequence = 0;
const itemFor = (itemId: string, targetId: string, level: number) => level === 3
  ? { itemId, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 3, type: 'open_short',
      prompt: `Applica una LEFT JOIN al caso ${++sequence}.`, referenceAnswer: 'Conserva le righe della tabella sinistra.',
      evaluation: { criteria: [{ id: 'c1', text: 'Conserva le righe di sinistra' }, { id: 'c2', text: 'Gestisce le righe senza corrispondenza' }] },
      estimatedDurationSeconds: 90, version: 1, status: 'draft' }
  : level === 1
  ? { itemId, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice',
      prompt: `Quale join conserva le righe di sinistra? (${++sequence})`,
      options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }, { id: 'o3', text: 'CROSS JOIN', correct: false }],
      estimatedDurationSeconds: 45, version: 1, status: 'draft' }
  : { itemId, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, type: 'completion',
      prompt: `Quale join conserva le righe di sinistra? (${++sequence})`, ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
      estimatedDurationSeconds: 45, version: 1, status: 'draft' };

/** Drafts in the order the provider received them. */
const drafts: { targetId: string; level: number }[] = [];
/** The next draft (or decision) the provider answers with a stream that never ends. */
let hang: { call: 'submit_exercise_draft' | 'submit_exercise_decision'; kind: 'keep_alive' | 'endless_content' } | null = null;
let holdNextDraft: PromiseWithResolvers<() => void> | null = null;
const open = new Set<ServerResponse>();

const chunk = (model: string, delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/**
 * A stream that stays open and never ends: SSE keep-alive comments only, or tool-call argument deltas of white space (what the long
 * calls of production did). The double keeps writing like a real provider: a stream that falls silent would meet the silence ceiling.
 */
function hangOn(response: ServerResponse, model: string, name: string, kind: 'keep_alive' | 'endless_content') {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  if (kind === 'endless_content') response.write(chunk(model, { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: '{"decision":"keep",' } }] }));
  const writer = setInterval(() => {
    response.write(kind === 'keep_alive' ? ': keep-alive\n\n' : chunk(model, { tool_calls: [{ index: 0, function: { arguments: ' ' } }] }));
  }, 100);
  response.on('close', () => clearInterval(writer));
}

describe('L3POOL: limits of a provider call and order of the pool', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      open.add(response);
      response.on('close', () => open.delete(response));
      let body = '';
      request.on('data', (data: Buffer) => { body += data.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        const name = input.tools[0]!.function.name;
        const content = input.messages.findLast((message) => message.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; targetId?: string; level?: number; draft?: object } : {};
        if (hang?.call === name) { const { kind } = hang; hang = null; hangOn(response, input.model, name, kind); return; }
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [
            { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
            { id: 'subqueries', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: [] },
          ],
          targets: [
            { id: 't1', conceptId: 'joins', revision: '1', statement: 'Applicare una join', requiredLevel: 3 },
            { id: 't2', conceptId: 'subqueries', revision: '1', statement: 'Applicare una sottoquery', requiredLevel: 3 },
          ],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subqueries'] }],
        };
        else if (name === 'submit_exercise_draft') {
          drafts.push({ targetId: preparation.targetId!, level: preparation.level! });
          output = { item: itemFor(preparation.itemId!, preparation.targetId!, preparation.level!) };
        } else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
        const reply = () => {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          response.write(chunk(input.model, { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }));
          response.write(chunk(input.model, {}, 'tool_calls'));
          response.end('data: [DONE]\n\n');
        };
        if (name === 'submit_exercise_draft' && holdNextDraft) { const held = holdNextDraft; holdNextDraft = null; held.resolve(reply); } else reply();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Provider not listening');

    writeLimits();
    process.env.MENTAT_LIMITS_FILE = join(limitsDirectory, 'limits.json');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'l3pool@example.test', password: 'a-long-l3pool-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
    const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    projectId = project.projectId;
    await projectReaches((snapshot) => snapshot.status === 'ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await projectReaches((snapshot) => snapshot.roadmap?.status === 'proposed');
  }, 180_000);

  afterAll(async () => {
    for (const response of open) response.destroy();
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
    if (originalLimits === undefined) delete process.env.MENTAT_LIMITS_FILE;
    else process.env.MENTAT_LIMITS_FILE = originalLimits;
    rmSync(limitsDirectory, { recursive: true, force: true });
  }, 60_000);

  it('takes the pool of the active node first, lower levels first, after the interactive request, also when the node changes with the pool queued', async () => {
    holdNextDraft = Promise.withResolvers<() => void>();
    const held = holdNextDraft.promise;
    const proposed = await client.getProject(projectId);
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    // The whole pool is queued and the single place is busy with its first draft, asked before any node was active.
    const reply = await held;
    expect(drafts).toEqual([{ targetId: 't1', level: 1 }]);
    expect((await client.getProject(projectId)).exercisePreparations).toHaveLength(16);

    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'subqueries' });
    // The queue follows the active node for the work still waiting in it: the eight preparations of «Sottoquery» move ahead.
    await expect.poll(async () => Number((await database.pool.query<{ count: string }>(
      `SELECT count(*) FROM pgboss.job j JOIN exercise_preparations p ON p.work_id::text = j.data->>'workId'
       WHERE j.name = 'exercise.prepare.background' AND j.state = 'created' AND p.target_id = 't2' AND j.priority > -4`)).rows[0]!.count), { timeout: 30_000 }).toBe(8);
    const interactive = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    reply();

    await expect.poll(async () => ((await client.getProject(projectId)).exercisePreparations ?? []).every((entry) => entry.status !== 'pending'), { timeout: 150_000 }).toBe(true);
    const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
    expect(preparations.find((entry) => entry.workId === interactive.workId)?.status).toBe('admitted');
    expect(preparations.every((entry) => entry.status === 'admitted')).toBe(true);
    // After the draft already in progress: the learner's request, then the active node level by level, then the other node level by level.
    expect(drafts.slice(1, 10)).toEqual([{ targetId: 't1', level: 2 }, ...[1, 1, 1, 2, 2, 2, 3, 3].map((level) => ({ targetId: 't2', level }))]);
    const rest = drafts.slice(10);
    expect(rest.length).toBeGreaterThan(0);
    expect(rest.every((entry) => entry.targetId === 't1')).toBe(true);
    expect(rest.map((entry) => entry.level)).toEqual(rest.map((entry) => entry.level).toSorted());
  }, 240_000);

  const attemptsOf = async (workId: string) => (await database.pool.query<{ role: string; status: string; cause: string | null; stop_reason: string | null; error_message: string | null; duration_ms: number | null }>(
    'SELECT role, status, cause, stop_reason, error_message, duration_ms FROM provider_attempts WHERE exercise_preparation_work_id = $1 ORDER BY attempt_number', [workId])).rows;
  const settled = async (workId: string) => {
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.find((entry) => entry.workId === workId)?.status, { timeout: 60_000 }).not.toBe('pending');
    return (await client.getProject(projectId)).exercisePreparations?.find((entry) => entry.workId === workId);
  };

  it('stops a level 3 draft whose stream only keeps itself alive, records why, and repeats it in the same preparation', async () => {
    writeLimits(SHORT_CALL_LIMITS);
    hang = { call: 'submit_exercise_draft', kind: 'keep_alive' };
    const receipt = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't2', level: 3 });
    expect(await settled(receipt.workId!)).toMatchObject({ status: 'admitted', level: 3 });
    const attempts = await attemptsOf(receipt.workId!);
    expect(attempts.map(({ role, status }) => [role, status])).toEqual([['exercise_generator', 'failed'], ['exercise_generator', 'received'], ['solver', 'received'], ['exercise_generator', 'received']]);
    expect(attempts[0]).toMatchObject({ cause: 'stopped', stop_reason: 'no_content', error_message: 'Provider sent no content within the first-content limit.' });
    expect(attempts[0]!.duration_ms).toBeLessThan(10_000);
  }, 90_000);

  it('stops a decision that keeps streaming beyond the total duration limit, records why, and repeats it in the same preparation', async () => {
    writeLimits(SHORT_CALL_LIMITS);
    hang = { call: 'submit_exercise_decision', kind: 'endless_content' };
    const receipt = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    expect(await settled(receipt.workId!)).toMatchObject({ status: 'admitted', level: 2 });
    const attempts = await attemptsOf(receipt.workId!);
    expect(attempts.map(({ role, status }) => [role, status])).toEqual([['exercise_generator', 'received'], ['solver', 'received'], ['exercise_generator', 'failed'], ['exercise_generator', 'received']]);
    expect(attempts[2]).toMatchObject({ cause: 'stopped', stop_reason: 'total_duration', error_message: 'Provider exceeded the total duration limit.' });
    expect(attempts[2]!.duration_ms).toBeGreaterThanOrEqual(3_000);
    expect(attempts[2]!.duration_ms).toBeLessThan(10_000);
  }, 90_000);
});
