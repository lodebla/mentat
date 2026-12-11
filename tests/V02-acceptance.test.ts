// Acceptance tests of V02 (memory rebuilt by contests and new revisions) and FIXV02 (historical read of a future sequence).
// Public API only (commands, project snapshot, event history) with a controlled provider.
// Harness copied from tests/R11-acceptance.test.ts (L2 recall checks, R10 patch flow); contests are E16's `contestEvaluation`.
// Assumptions to adapt (and log): the current memory stays in `snapshot.memory[].memory` with targetId, targetRevision,
// status and dueAt; the authorized historical read is `GET /api/projects/:id/memory?atSeq=N` (any JSON, compared whole).
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
const providerCalls: string[] = [];
let endpointCredentialId = '';
const performanceId = crypto.randomUUID();
let nextPatch: unknown = null;
const chainRoadmap = false;
let database: DatabaseConnection;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

// The generator returns a valid item for whatever target and level it is asked for.
const itemFor = (targetId: string, level: number, sequence: number) => level === 3
  ? { itemId: `e06-${targetId}-l3-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
      level: 3, type: 'open_short', prompt: `Applica una LEFT JOIN al caso ${sequence}.`, referenceAnswer: 'Conserva le righe della tabella sinistra.',
      evaluation: { criteria: [{ id: 'c1', text: 'Conserva le righe di sinistra' }, { id: 'c2', text: 'Gestisce le righe senza corrispondenza' }] },
      estimatedDurationSeconds: 90, version: 1, status: 'draft' }
  : level === 1
  ? { itemId: `e06-${targetId}-l1-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
      level: 1, type: 'multiple_choice', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
      options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }, { id: 'o3', text: 'CROSS JOIN', correct: false }],
      estimatedDurationSeconds: 45, version: 1, status: 'draft' }
  : { itemId: `e06-${targetId}-l2-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
      level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
      ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
      estimatedDurationSeconds: 45, version: 1, status: 'draft' };
let generated = 0;
let failPreparation = false;
let holdDrafts = false;
const heldDrafts: { targetId: string; reply: () => void }[] = [];
let holdDecision = false;

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 40_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(100);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

describe('V02 acceptance: contests and new revisions rebuild memory from the valid evidence without revoking the past', () => {
  afterEach(() => {
    failPreparation = false;
    holdDrafts = false;
    holdDecision = false;
    for (const pending of heldDrafts.splice(0)) pending.reply();
  });
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { type: string; text?: string }[] }[] };
        const name = input.model === 'tutor' ? 'explain' : input.tools[0]!.function.name;
        const content = input.messages.findLast((message) => message.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; targetRevision?: string; level?: number; difficultyBand?: string; draft?: object } : {};
        providerCalls.push(name);
        let output: unknown;
        // The chain variant makes the pretest ask the dependent node first (equal scores go to the smaller ID): its ancestor is inferred.
        if (name === 'propose_roadmap' && chainRoadmap) output = {
          version: '1', concepts: [
            { id: 'advanced', title: 'Join avanzate', estimatedMinutes: 30, prerequisiteIds: ['basics'] },
            { id: 'basics', title: 'Basi delle join', estimatedMinutes: 30, prerequisiteIds: [] },
          ],
          targets: [
            { id: 'a1', conceptId: 'advanced', revision: '1', statement: 'Scegliere la join adatta', requiredLevel: 3 },
            { id: 'b1', conceptId: 'basics', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
          ],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['advanced', 'basics'] }],
        };
        else if (name === 'propose_roadmap') output = {
          version: '1', concepts: [
            { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
            { id: 'subqueries', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
          ],
          targets: [
            { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
            { id: 't2', conceptId: 'subqueries', revision: '1', statement: 'Spiegare una sottoquery', requiredLevel: 3 },
          ],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subqueries'] }],
        };
        else if (name === 'propose_roadmap_patch') output = nextPatch;
        else if (name === 'submit_exercise_draft') {
          if (failPreparation) { response.writeHead(500); response.end('provider unavailable'); return; }
          // The request names the target and level being prepared; answer with a matching fresh item.
          const targetId = preparation.targetId ?? 't1';
          const level = preparation.level ?? 2;
          output = { item: { ...itemFor(targetId, level, ++generated), targetRevision: preparation.targetRevision ?? '1', ...(preparation.difficultyBand ? { difficultyBand: preparation.difficultyBand } : {}) } };
        }
        else if (name === 'explain') output = { conceptId: 'joins', intent: 'Continuare la conversazione durante la preparazione', presentation: { message: 'Possiamo continuare con le join mentre la verifica viene preparata.' } };
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else output = { decision: holdDecision ? 'hold' : 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: holdDecision, item: preparation.draft };
        const reply = () => {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
          response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
          response.end('data: [DONE]\n\n');
        };
        if (holdDrafts && name === 'submit_exercise_draft') heldDrafts.push({ targetId: preparation.targetId!, reply });
        else reply();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Provider not listening');

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    database = createDatabase(environment.databaseUrl);
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'v02@example.test', password: 'a-long-v02-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }

  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  async function approvedProject(topic: string): Promise<string> {
    const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    const projectId = project.projectId;
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap?.status === 'proposed' || snapshot.roadmap?.status === 'failed', 'Roadmap was not proposed.');
    expect(proposed.roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    return projectId;
  }

  /** One direct check outside the pretest, in the active session, answered right or wrong. */
  async function check(projectId: string, sessionId: string, targetId: string, right: boolean): Promise<string> {
    // The learner already passed the target at level 1: the check is the level-2 recall item.
    await seedStudyPass(environment.databaseUrl, { projectId, targetId });
    const known = new Set(((await client.getProject(projectId)).exercises ?? []).map(({ exerciseId }) => exerciseId));
    await client.administerExercise(projectId, { commandId: newCommandId(), targetId });
    const shown = await eventually(() => client.getProject(projectId), (snapshot) => (snapshot.exercises ?? []).some((entry) => !known.has(entry.exerciseId) && entry.sessionId === sessionId && entry.phase === 'awaiting_answer'), 'The check was not administered.', 120_000);
    const exerciseId = shown.exercises!.find((entry) => !known.has(entry.exerciseId) && entry.sessionId === sessionId)!.exerciseId;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: right ? 'LEFT JOIN' : 'INNER JOIN' }] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: right ? 'easy' : 'effortful' });
    await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'The check was not evaluated.');
    return exerciseId;
  }

  const memoryOf = (snapshot: { memory?: Record<string, unknown>[] }, targetId: string, targetRevision: string) => (snapshot.memory ?? [])
    .map((entry) => entry.memory as { targetId: string; targetRevision: string; status: string; dueAt?: string | null } | undefined)
    .find((memory) => memory?.targetId === targetId && memory.targetRevision === targetRevision);
  const lastSeq = async (projectId: string) => Math.max(0, ...(await client.getProjectEventHistory(projectId, undefined, 100)).events.map((event) => event.seq));
  const historical = async (projectId: string, atSeq: number) => {
    const response = await fetch(`${environment.baseUrl}/api/projects/${projectId}/memory?atSeq=${atSeq}`, { headers: { cookie } });
    expect(response.status).toBe(200);
    return await response.json() as unknown;
  };

  it('a contested recall leaves memory rebuilt from the remaining recall, keeps accesses and never changes the historical read', async () => {
    const projectId = await approvedProject('Memoria e contestazione');
    const session = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
    await check(projectId, session, 't1', true);
    const second = await check(projectId, session, 't1', true);
    const before = await client.getProject(projectId);
    expect(memoryOf(before, 't1', '1')?.status).toBe('scheduled');
    const mark = await lastSeq(projectId);
    const past = await historical(projectId, mark);

    await client.contestEvaluation(projectId, { commandId: newCommandId(), exerciseId: second });
    const after = await eventually(() => client.getProject(projectId), (snapshot) => JSON.stringify(snapshot.memory) !== JSON.stringify(before.memory), 'Memory was not rebuilt.');
    // One valid recall remains: memory is rebuilt from it, not reset by `needsVerification`.
    expect(memoryOf(after, 't1', '1')?.status).toBe('scheduled');
    expect(memoryOf(after, 't1', '1')?.dueAt).toBeTruthy();
    // Nothing already granted is revoked.
    expect(after.focus.access).toEqual(before.focus.access);
    expect(after.focus.availability.find((entry) => entry.conceptId === 'joins')!.learnedTargetCount)
      .toBe(before.focus.availability.find((entry) => entry.conceptId === 'joins')!.learnedTargetCount);
    // The authorized historical read up to the earlier sequence uses the snapshots of that time.
    expect(await historical(projectId, mark)).toEqual(past);
  }, 600_000);

  it('a new revision starts with unknown memory and no due date, asks for reconfirmation and invents no failure', async () => {
    const projectId = await approvedProject('Memoria e revisione');
    const session = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
    await check(projectId, session, 't1', true);
    const before = await client.getProject(projectId);
    expect(memoryOf(before, 't1', '1')?.dueAt).toBeTruthy();
    const mark = await lastSeq(projectId);
    const past = await historical(projectId, mark);

    nextPatch = { operations: [{ type: 'update_target', targetId: 't1', change: { kind: 'same_objective', statement: 'Spiegare una LEFT JOIN e i suoi NULL', requiredLevel: 2 } }] };
    await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, request: 'Precisa l’obiettivo sulle join' });
    const proposed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmapPatch?.status === 'proposed' || snapshot.roadmapPatch?.status === 'failed', 'Patch was not proposed.', 60_000);
    const confirmed = await fetch(`${environment.baseUrl}/api/projects/${projectId}/commands/confirm_roadmap_patch`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ commandId: newCommandId(), workId: proposed.roadmapPatch!.workId, expectedRoadmapVersion: proposed.roadmap!.version, expectedPatchVersion: proposed.roadmapPatch!.version }),
    });
    expect(confirmed.status).toBe(200);
    const after = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap!.version > before.roadmap!.version, 'Patch was not applied.');
    const revision = after.roadmap!.proposal!.targets.find((target) => target.id === 't1')!.revision;
    expect(revision).not.toBe('1');

    // The new revision has no memory yet: unknown and no due date; nothing from revision 1 is carried over or turned into a failure.
    const current = memoryOf(after, 't1', revision);
    expect(current?.dueAt ?? null).toBeNull();
    if (current) expect(current.status).toBe('unknown');
    expect(after.focus.availability.find((entry) => entry.conceptId === 'joins')!.reconfirmTargetIds).toEqual(['t1']);
    expect(after.focus.availability.find((entry) => entry.conceptId === 'joins')!.learnedTargetCount)
      .toBe(before.focus.availability.find((entry) => entry.conceptId === 'joins')!.learnedTargetCount);
    expect(JSON.stringify(after.memory)).not.toMatch(/"verdict":"fail"/);
    // The recalculation is a MemorySnapshot of its own, referring to the patch event; the read up to the earlier sequence is unchanged.
    const applied = (await client.getProjectEventHistory(projectId, undefined, 100)).events.find((event) => event.type === 'roadmap_patch_applied')!;
    const latest = await historical(projectId, applied.seq) as { memory: { targetId: string; targetRevision: string; eventId: string; memory: { status: string; dueAt?: string | null } }[] };
    expect(latest.memory.find((entry) => entry.targetId === 't1' && entry.targetRevision === revision)).toMatchObject({ eventId: applied.eventId, memory: { status: 'unknown' } });
    expect(latest.memory.find((entry) => entry.targetId === 't1' && entry.targetRevision === revision)!.memory.dueAt ?? null).toBeNull();
    expect(await historical(projectId, mark)).toEqual(past);
  }, 600_000);

  // FIXV02 (reviews/V02.md, finding 1): the historical read refuses a sequence the project has not recorded yet instead of labelling
  // the current memory with a future bound, keeps 0 as the initial bound, and answers the same sequence once a fact has recorded it.
  it('refuses a future sequence, keeps 0 as the initial bound, and answers the sequence once a fact records it', async () => {
    const read = (projectId: string, atSeq: number) => fetch(`${environment.baseUrl}/api/projects/${projectId}/memory?atSeq=${atSeq}`, { headers: { cookie } });
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Memoria futura', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
    const last = await lastSeq(projectId);

    const future = await read(projectId, last + 1);
    expect(future.status).toBe(400);
    expect(await future.json()).toMatchObject({ error: 'invalid_request' });
    expect((await read(projectId, last + 100)).status).toBe(400);
    expect((await read(projectId, last)).status).toBe(200);
    expect((await read(projectId, 0)).status).toBe(200);

    // A new fact records the next sequence: the read that was refused now answers with that bound.
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: crypto.randomUUID(), statement: 'Scrivere query' }] });
    await eventually(() => lastSeq(projectId), (seq) => seq > last, 'No new fact was recorded.');
    const recorded = await read(projectId, last + 1);
    expect(recorded.status).toBe(200);
    expect(await recorded.json()).toMatchObject({ projectId, atSeq: last + 1 });
  }, 120_000);
});
