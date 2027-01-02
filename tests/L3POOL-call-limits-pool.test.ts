// L3POOL: a Generator call that hangs is stopped by the code and repeated in the same preparation, once per preparation; the pool
// prepares the active node first. Public API (commands, project snapshot, CLI status) with a controlled provider, one worker place,
// and the trace of the invocations. Each case builds its own project; a hung call is only ever the one of the learner's interactive
// preparation, so the pool keeps being answered at once beside it. The call limits are the configured ones, shortened at the system
// boundary; real timers at the process boundary, the arithmetic of the limits is proven with an injected clock in the unit tests.
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { REVIEWER_SCENARIOS } from '../packages/llm/src/role-verification';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const originalLimits = process.env.MENTAT_LIMITS_FILE;
const limitsDirectory = mkdtempSync(join(tmpdir(), 'mentat-l3pool-'));
/**
 * The limits file is read at each provider invocation: replacing it changes the limits of the next calls. One worker place, so the
 * order in which the queue hands out the pool is the order of the provider calls. The preparation queues, read once when the worker
 * starts, are polled every half second instead of every two, so a pool of twelve passes in a few seconds.
 */
const writeLimits = (overrides: Record<string, number> = {}) => {
  const file = join(limitsDirectory, 'limits.json');
  writeFileSync(`${file}.next`, JSON.stringify({ ...JSON.parse(readFileSync('config/limits.json', 'utf8')) as object, workerConcurrency: 1, workerInteractiveReserved: 0, preparationPollingIntervalSeconds: 0.5, ...overrides }));
  renameSync(`${file}.next`, file);
};
/** The double answers every call that does not hang within milliseconds; a hung call meets these limits, seconds later. */
const SHORT_CALL_LIMITS = { modelFirstContentMs: 2_000, modelTotalMs: 4_000 };

let environment: TestEnvironment;
let database: DatabaseConnection;
let server: Server;
let client: MentatClient;
let cookie = '';
let solverConfigId = '';
let endpointCredentialId = '';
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

/** The required levels of the two targets of the next roadmap the double proposes; each roadmap has its own node and target ids. */
let nextLevels: [2 | 3, 2 | 3] = [2, 2];
let roadmaps = 0;
/** Drafts in the order the provider received them. */
const drafts: { itemId: string; targetId: string; level: number; memoryMeasurement?: string }[] = [];
/** What a call is about: the target and level of a draft or a decision, nothing for the other calls. */
type Subject = { targetId?: string; level?: number };
/**
 * A hang with a subject meets only the call of an interactive preparation: the learner's request, never the pool beside it. One
 * with a `marker` meets only a call whose request contains it, such as the question of a role verification.
 */
type Hang = { call: string; kind: 'keep_alive' | 'endless_content'; subject?: Required<Subject>; marker?: string };
/** The next calls the provider answers with a stream that never ends, each used once by the first call it matches. */
const hangs: Hang[] = [];
/** The next draft of this target waits until the test answers it. */
let holdNextDraft: { targetId: string; reply: PromiseWithResolvers<() => void> } | null = null;
const REFERENCE_MARKER = 'CASO-L3POOL';
const open = new Set<ServerResponse>();

const chunk = (model: string, delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/**
 * A stream that stays open and never ends: SSE keep-alive comments only, or tool-call argument deltas of white space. The double keeps
 * writing like a real provider: a stream that falls silent would meet the silence ceiling instead.
 */
function hangOn(response: ServerResponse, model: string, name: string, kind: Hang['kind']) {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  if (kind === 'endless_content') response.write(chunk(model, { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: '{"decision":"keep",' } }] }));
  const writer = setInterval(() => {
    response.write(kind === 'keep_alive' ? ': keep-alive\n\n' : chunk(model, { tool_calls: [{ index: 0, function: { arguments: ' ' } }] }));
  }, 100);
  response.on('close', () => clearInterval(writer));
}

function answer(response: ServerResponse, model: string, name: string, output: unknown) {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(chunk(model, { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }));
  response.write(chunk(model, {}, 'tool_calls'));
  response.end('data: [DONE]\n\n');
}

const verdict = (met: [boolean, boolean], quote: string, flags: string[] = []) => ({
  criteria: [{ id: 'c1', met: met[0], quote: met[0] ? quote : null }, { id: 'c2', met: met[1], quote: met[1] ? quote : null }],
  misconceptions: quote.includes('Un NULL vale sempre zero.') ? [{ text: 'equates NULL with zero', quote: 'Un NULL vale sempre zero.', criterionId: null }] : [], flags,
});

/** The verdict the author of a Reviewer scenario expects. */
const scenarioVerdict = ({ input, met, flag }: (typeof REVIEWER_SCENARIOS)[number]) => ({
  ...verdict([false, false], input.learnerAnswer, flag ? [flag] : []),
  criteria: input.criteria.map(({ id }) => met[id] ? { id, met: true, quote: input.learnerAnswer }
    : { id, met: false, quote: null, request: met[id] === null ? null : input.prompt }),
});

/** Waits for a fact of the worker, also in a hook, where `expect.poll` is not available: up to 60 s, every 100 ms. */
async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string): Promise<T> {
  for (let tries = 0; tries < 600; tries++) {
    const value = await read();
    if (ready(value)) return value;
    await delay(100);
  }
  throw new Error(message);
}

/** Each case: a new project of two nodes without prerequisites, with its roadmap proposed. */
type Project = { projectId: string; version: number; nodes: [string, string]; targets: [string, string] };
async function proposedProject(levels: [2 | 3, 2 | 3] = [2, 2]): Promise<Project> {
  nextLevels = levels;
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await until(() => client.getProject(projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await until(() => client.getProject(projectId), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  const n = roadmaps;
  return { projectId, version: proposed.roadmap!.version, nodes: [`joins-${n}`, `subqueries-${n}`], targets: [`a-${n}`, `b-${n}`] };
}
const pending = async (projectId: string) => ((await client.getProject(projectId)).exercisePreparations ?? []).filter((entry) => entry.status === 'pending').length;

/** A project with its roadmap approved: its pool runs beside the case, answered at once. */
async function approvedProject(levels: [2 | 3, 2 | 3] = [2, 2]): Promise<Project> {
  const project = await proposedProject(levels);
  await client.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: project.version });
  return project;
}

const attemptsOf = async (workId: string) => (await database.pool.query<{ role: string; status: string; cause: string | null; stop_reason: string | null; error_message: string | null; duration_ms: number | null }>(
  'SELECT role, status, cause, stop_reason, error_message, duration_ms FROM provider_attempts WHERE exercise_preparation_work_id = $1 ORDER BY attempt_number', [workId])).rows;
const settled = async (projectId: string, workId: string) => {
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.find((entry) => entry.workId === workId)?.status).not.toBe('pending');
  return (await client.getProject(projectId)).exercisePreparations?.find((entry) => entry.workId === workId);
};

describe('L3POOL: limits of a provider call and order of the pool', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      open.add(response);
      response.on('close', () => open.delete(response));
      let body = '';
      request.on('data', (data: Buffer) => { body += data.toString('utf8'); });
      request.on('end', () => void (async () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        const name = input.tools[0]!.function.name;
        if (input.model === 'reviewer') {
          // The author's checks are answered as the author expects, so that the reference case runs.
          const scenario = REVIEWER_SCENARIOS.find((entry) => body.includes(JSON.stringify(entry.input.learnerAnswer).slice(1, -1)));
          if (scenario) { answer(response, input.model, name, scenarioVerdict(scenario)); return; }
          const index = hangs.findIndex((hang) => hang.call === 'reviewer');
          if (index >= 0 && body.includes(REFERENCE_MARKER)) { const [hang] = hangs.splice(index, 1); hangOn(response, input.model, name, hang!.kind); return; }
          answer(response, input.model, name, verdict([true, true], REFERENCE_MARKER));
          return;
        }
        const content = input.messages.findLast((message) => message.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; targetId?: string; level?: number; memoryMeasurement?: string; draft?: { itemId: string; knowledgeTarget: string; level: number } } : {};
        const subject: Subject = preparation.draft ? { targetId: preparation.draft.knowledgeTarget, level: preparation.draft.level } : { targetId: preparation.targetId, level: preparation.level };
        // The item of a preparation carries its work id.
        const workId = preparation.draft?.itemId ?? preparation.itemId;
        const interactive = workId !== undefined && (await database.pool.query<{ priority: string }>('SELECT priority FROM exercise_preparations WHERE work_id = $1', [workId])).rows[0]?.priority === 'interactive';
        const index = hangs.findIndex((hang) => hang.call === name && (!hang.marker || body.includes(hang.marker))
          && (!hang.subject || (interactive && hang.subject.targetId === subject.targetId && hang.subject.level === subject.level)));
        if (index >= 0) { const [hang] = hangs.splice(index, 1); hangOn(response, input.model, name, hang!.kind); return; }
        let output: unknown;
        if (name === 'propose_roadmap') {
          const n = ++roadmaps;
          output = {
            version: '1', concepts: [
              { id: `joins-${n}`, title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
              { id: `subqueries-${n}`, title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: [] },
            ],
            targets: [
              { id: `a-${n}`, conceptId: `joins-${n}`, revision: '1', statement: 'Applicare una join', requiredLevel: nextLevels[0] },
              { id: `b-${n}`, conceptId: `subqueries-${n}`, revision: '1', statement: 'Applicare una sottoquery', requiredLevel: nextLevels[1] },
            ],
            performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: [`joins-${n}`, `subqueries-${n}`] }],
          };
        } else if (name === 'submit_exercise_draft') {
          drafts.push({ itemId: preparation.itemId!, targetId: preparation.targetId!, level: preparation.level!, ...(preparation.memoryMeasurement ? { memoryMeasurement: preparation.memoryMeasurement } : {}) });
          output = { item: itemFor(preparation.itemId!, preparation.targetId!, preparation.level!) };
        } else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
        const reply = () => answer(response, input.model, name, output);
        if (name === 'submit_exercise_draft' && holdNextDraft && holdNextDraft.targetId === preparation.targetId) { const held = holdNextDraft.reply; holdNextDraft = null; held.resolve(reply); } else reply();
      })());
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
    endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer']] as const) {
      const configured = await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
      if (role === 'solver') solverConfigId = configured.modelConfigId;
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
  }, 180_000);

  afterAll(async () => {
    for (const response of open) response.destroy();
    // The pools of the cases may still be running: the worker stops first, then the provider, which reads the database, then the
    // database connections of the test, before the environment drops the database.
    await environment?.stopWorkersGracefully();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
    await database?.pool.end();
    await environment?.close();
    if (originalLimits === undefined) delete process.env.MENTAT_LIMITS_FILE;
    else process.env.MENTAT_LIMITS_FILE = originalLimits;
    rmSync(limitsDirectory, { recursive: true, force: true });
  }, 60_000);

  describe('order of the pool', () => {
    // The barrier on the delivery: the whole pool is queued while the single place is busy with its first draft, held until the case
    // has moved the learner to the other node and asked for an exercise. Only this suite runs it, so no other case waits on the place.
    let project: Project;
    let before = 0;
    let reply: (() => void) | null = null;
    beforeAll(async () => {
      writeLimits();
      project = await proposedProject();
      holdNextDraft = { targetId: project.targets[0], reply: Promise.withResolvers<() => void>() };
      const held = holdNextDraft.reply.promise;
      before = drafts.length;
      await client.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: project.version });
      reply = await held;
    });
    afterAll(() => { reply?.(); });

    it('takes the pool of the active node first, the first item of every level before any second one, after the interactive request, also when the node changes with the pool queued', async () => {
      const { projectId, nodes, targets: [a, b] } = project;
      const mine = () => drafts.slice(before).filter((entry) => entry.targetId === a || entry.targetId === b).map(({ targetId, level }) => ({ targetId, level }));
      // The first draft was asked before any node was active.
      expect(mine()).toEqual([{ targetId: a, level: 1 }]);
      expect((await client.getProject(projectId)).exercisePreparations).toHaveLength(12);

      await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: nodes[1] });
      // The queue follows the active node for the work still waiting in it: the six preparations of «Sottoquery» move ahead.
      await expect.poll(async () => Number((await database.pool.query<{ count: string }>(
        `SELECT count(*) FROM pgboss.job j JOIN exercise_preparations p ON p.work_id::text = j.data->>'workId'
         WHERE j.name = 'exercise.prepare.background' AND j.state = 'created' AND p.target_id = $1 AND j.priority > -4`, [b])).rows[0]!.count)).toBe(6);
      const interactive = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: a, level: 2 });
      reply!();
      reply = null;

      await expect.poll(() => pending(projectId)).toBe(0);
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      expect(preparations.find((entry) => entry.workId === interactive.workId)?.status).toBe('admitted');
      expect(preparations.every((entry) => entry.status === 'admitted')).toBe(true);
      // After the draft already in progress: the learner's request, then the active node, then the other node. Inside a node the first
      // item of level 1 and of level 2 come before the second items, and those before the third ones.
      expect(mine().slice(1, 8)).toEqual([{ targetId: a, level: 2 }, ...[1, 2, 1, 2, 1, 2].map((level) => ({ targetId: b, level }))]);
      const rest = mine().slice(8);
      expect(rest.every((entry) => entry.targetId === a)).toBe(true);
      // The other node follows the same rule. Its first item of level 1 was the draft in progress: the first item of level 2 comes
      // next, then the second items of both levels, then the third ones.
      expect(rest.map((entry) => entry.level)).toEqual([2, 1, 2, 1, 2]);
    });

    it('asks the first place of every level 2 pool as a recall item of the intermediate band, and no other place', async () => {
      const { projectId, targets: [a, b] } = project;
      reply?.();
      reply = null;
      await expect.poll(() => pending(projectId), { timeout: 60_000 }).toBe(0);
      const places = new Map((await database.pool.query<{ work_id: string; level: number; unlock_ordinal: number | null; difficulty_band: string | null }>(
        'SELECT work_id, level, unlock_ordinal, difficulty_band FROM exercise_preparations WHERE project_id = $1', [projectId])).rows.map((row) => [row.work_id, row]));
      const asked = drafts.slice(before).filter((entry) => entry.targetId === a || entry.targetId === b)
        .map((entry) => ({ level: places.get(entry.itemId)!.level, place: places.get(entry.itemId)!.unlock_ordinal, band: places.get(entry.itemId)!.difficulty_band, memoryMeasurement: entry.memoryMeasurement ?? null }));
      // The first level 2 pass of a target then measures its recall, in the band the selection asks first: the target gets a memory,
      // and the review plan can propose it.
      const first = { level: 2, place: 0, band: 'intermediate', memoryMeasurement: 'recall' };
      expect(asked.filter((entry) => entry.level === 2 && entry.place === 0)).toEqual([first, first]);
      expect(asked.filter((entry) => !(entry.level === 2 && entry.place === 0)).every((entry) => entry.memoryMeasurement === null)).toBe(true);
    });
  });

  it('stops a level 3 draft whose stream only keeps itself alive, records why, and repeats it in the same preparation', async () => {
    const { projectId, targets: [, b] } = await approvedProject([2, 3]);
    writeLimits(SHORT_CALL_LIMITS);
    hangs.push({ call: 'submit_exercise_draft', kind: 'keep_alive', subject: { targetId: b, level: 3 } });
    const receipt = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: b, level: 3 });
    expect(await settled(projectId, receipt.workId!)).toMatchObject({ status: 'admitted', level: 3 });
    const attempts = await attemptsOf(receipt.workId!);
    expect(attempts.map(({ role, status }) => [role, status])).toEqual([['exercise_generator', 'failed'], ['exercise_generator', 'received'], ['solver', 'received'], ['exercise_generator', 'received']]);
    expect(attempts[0]).toMatchObject({ cause: 'stopped', stop_reason: 'no_content', error_message: 'Provider sent no content within the first-content limit.' });
    expect(attempts[0]!.duration_ms).toBeGreaterThanOrEqual(SHORT_CALL_LIMITS.modelFirstContentMs);
    expect(attempts[0]!.duration_ms).toBeLessThan(SHORT_CALL_LIMITS.modelTotalMs);
  });

  it('stops a decision that keeps streaming beyond the total duration limit, records why, repeats it in the same preparation, and the status says which limit', async () => {
    const { projectId, targets: [a] } = await approvedProject();
    // A configuration of its own: its only fault is the one of this case, whatever ran before at the same instant of the test clock.
    const generator = await client.configureModel({ role: 'exercise_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'generator-total', endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    const disclosure = (await client.getProviderDisclosures()).find(({ modelConfigId }) => modelConfigId === generator.modelConfigId)!;
    await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    writeLimits(SHORT_CALL_LIMITS);
    hangs.push({ call: 'submit_exercise_decision', kind: 'endless_content', subject: { targetId: a, level: 2 } });
    const receipt = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: a, level: 2 });
    expect(await settled(projectId, receipt.workId!)).toMatchObject({ status: 'admitted', level: 2 });
    const attempts = await attemptsOf(receipt.workId!);
    expect(attempts.map(({ role, status }) => [role, status])).toEqual([['exercise_generator', 'received'], ['solver', 'received'], ['exercise_generator', 'failed'], ['exercise_generator', 'received']]);
    expect(attempts[2]).toMatchObject({ cause: 'stopped', stop_reason: 'total_duration', error_message: 'Provider exceeded the total duration limit.' });
    expect(attempts[2]!.duration_ms).toBeGreaterThanOrEqual(SHORT_CALL_LIMITS.modelTotalMs);
    const status = JSON.parse(await environment.runCli(['status', '--json'])) as { providers: { role: string; modelConfigId: string; lastError: { message: string } | null }[] };
    expect(status.providers.find(({ role }) => role === 'exercise_generator')).toMatchObject({
      modelConfigId: generator.modelConfigId, lastError: { message: 'Invocazione interrotta: la risposta ha superato la durata massima' },
    });
  });

  it('repeats one call per preparation in total: a second stop after the repetition fails the preparation', async () => {
    const { projectId, targets: [, b] } = await approvedProject();
    writeLimits(SHORT_CALL_LIMITS);
    hangs.push({ call: 'submit_exercise_draft', kind: 'keep_alive', subject: { targetId: b, level: 2 } }, { call: 'submit_exercise_decision', kind: 'endless_content', subject: { targetId: b, level: 2 } });
    const receipt = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: b, level: 2 });
    expect(await settled(projectId, receipt.workId!)).toMatchObject({ status: 'failed' });
    const attempts = await attemptsOf(receipt.workId!);
    expect(attempts.map(({ role, status, stop_reason: stop }) => [role, status, stop])).toEqual([
      ['exercise_generator', 'failed', 'no_content'], ['exercise_generator', 'received', null], ['solver', 'received', null], ['exercise_generator', 'failed', 'total_duration'],
    ]);
  });

  it('never repeats a call whose output arrived but whose saving did not confirm, and closes it as uncertain with the work', async () => {
    const { projectId, targets: [a] } = await approvedProject();
    // The output of the learner's draft arrives; its saving reports no row written, as when the database stored it and the reply was lost.
    await database.pool.query(`CREATE FUNCTION l3pool_lost_save() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.status = 'received' AND NEW.role = 'exercise_generator' AND EXISTS (SELECT 1 FROM exercise_preparations p WHERE p.work_id = NEW.exercise_preparation_work_id AND p.target_id = '${a}' AND p.priority = 'interactive')
      THEN RETURN NULL; END IF; RETURN NEW; END $$`);
    await database.pool.query('CREATE TRIGGER l3pool_lost_save BEFORE UPDATE ON provider_attempts FOR EACH ROW EXECUTE FUNCTION l3pool_lost_save()');
    try {
      const receipt = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: a, level: 1 });
      expect(await settled(projectId, receipt.workId!)).toMatchObject({ status: 'failed' });
      expect(drafts.filter((entry) => entry.itemId === receipt.workId)).toHaveLength(1);
      // Nothing sends it again, so the work that failed does not leave it «in invio».
      expect((await attemptsOf(receipt.workId!)).map(({ role, status }) => [role, status])).toEqual([['exercise_generator', 'uncertain']]);
    } finally {
      await database.pool.query('DROP TRIGGER l3pool_lost_save ON provider_attempts');
      await database.pool.query('DROP FUNCTION l3pool_lost_save()');
    }
  });

  it('does not find a solver unsuitable for streaming when a verification call is stopped after content arrived', async () => {
    writeLimits(SHORT_CALL_LIMITS);
    // The question of the first solver scenario of the verification; the solver calls of the pools running beside it are answered.
    hangs.push({ call: 'submit_solver_feedback', kind: 'endless_content', marker: 'Indica il nome della join' });
    const { verificationId } = await client.verifyModel({ role: 'solver', modelConfigId: solverConfigId, approved: true });
    await expect.poll(async () => (await client.getModelVerification(verificationId)).classification).not.toBeNull();
    const verification = await client.getModelVerification(verificationId);
    expect(verification.classification).not.toBe('unsuitable');
    const stopped = (await database.pool.query<{ stop_reason: string; first_token_ms: number | null }>(
      "SELECT stop_reason, first_token_ms FROM provider_attempts WHERE verification_id = $1 AND cause = 'stopped'", [verificationId])).rows;
    expect(stopped).toEqual([{ stop_reason: 'total_duration', first_token_ms: expect.any(Number) }]);
  });

  it('keeps why a reference case of the Reviewer was stopped, although its message is replaced', async () => {
    await environment.runCli(['reference-cases', 'set-prompt-author', '--person', 'autore-prompt']);
    // A set is published with one case of every category; the first case sent is the one the provider leaves without content.
    for (const category of ['concise_correct', 'paraphrase', 'fluent_wrong', 'conceptual_error', 'pass_partial_boundary', 'manipulation']) {
      const prepared = JSON.parse(await environment.runCli(['reference-cases', 'add-prepared', '--input-json', JSON.stringify({
        question: 'Perché un ordine ha un solo cliente?', criteria: [{ id: 'c1', text: 'Parla della chiave del cliente' }, { id: 'c2', text: 'Dice che il cliente è uno solo' }],
        referenceAnswer: 'La chiave del cliente.', answer: `Risposta preparata ${REFERENCE_MARKER} ${category}`, category,
      })])) as { caseId: string };
      await environment.runCli(['reference-cases', 'label', '--input-json', JSON.stringify({
        caseId: prepared.caseId, labeler: 'esperta-dominio', category, validation: { question: true, criteria: true, referenceAnswer: true },
        criteria: [{ id: 'c1', met: true }, { id: 'c2', met: true }],
      })]);
    }
    await environment.runCli(['reference-cases', 'publish']);
    writeLimits(SHORT_CALL_LIMITS);
    hangs.push({ call: 'reviewer', kind: 'keep_alive' });
    const { verificationId } = await client.verifyModel({ role: 'reviewer', approved: true });
    await expect.poll(async () => (await client.getModelVerification(verificationId)).completedAt).not.toBeNull();
    const stopped = (await database.pool.query<{ stop_reason: string; error_message: string }>(
      "SELECT stop_reason, error_message FROM provider_attempts WHERE verification_id = $1 AND cause = 'stopped'", [verificationId])).rows;
    expect(stopped).toEqual([{ stop_reason: 'no_content', error_message: expect.stringMatching(/caso di riferimento/) }]);
  });
});
