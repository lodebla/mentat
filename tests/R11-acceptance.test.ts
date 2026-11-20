// Acceptance tests written by the orchestrator BEFORE the implementation of R11.
// Public API only (commands, exercise view, project snapshot, event history) with a controlled provider.
// The implementer may change them, but every change is compared against the saved original and must be justified
// under «Modifiche ai test di acceptance» in decisions/R11.md. The behaviour asserted below must not change.
// Harness copied from tests/R09-acceptance.test.ts; the patch flow is R10's `confirm_roadmap_patch`.
// Assumptions to adapt (and log): the current orientation stays exposed as `snapshot.pretest.classifications[targetId]`
// (values of R09: verified_l2, presumed_known, needs_check, unassessed); a target whose revision changed shows a
// re-examination state other than `verified_l2` for the new revision.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
const providerCalls: string[] = [];
let endpointCredentialId = '';
const performanceId = crypto.randomUUID();
let nextPatch: unknown = null;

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

describe('R11 acceptance: newer direct observations and new revisions correct the orientation without closing accesses', () => {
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
        if (name === 'propose_roadmap') output = {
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'r11@example.test', password: 'a-long-r11-password', birthYear: 1990 });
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

  async function pretestVerified(topic: string): Promise<{ projectId: string; pretestExerciseId: string }> {
    const projectId = await approvedProject(topic);
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' });
    const running = await eventually(() => client.getProject(projectId), (snapshot) => Boolean(snapshot.pretest?.currentExerciseId), 'Pretest asked nothing.', 60_000);
    const exerciseId = running.pretest!.currentExerciseId!;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Pretest answer was not evaluated.');
    await client.stopPretest(projectId, { commandId: newCommandId() });
    const stopped = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.classifications?.t1 === 'verified_l2', 'Pretest did not verify t1.');
    expect(stopped.pretest?.classifications?.t1).toBe('verified_l2');
    return { projectId, pretestExerciseId: exerciseId };
  }

  it('a newer direct observation prevails over the pretest orientation, keeps its origin readable and closes no access', async () => {
    const { projectId, pretestExerciseId } = await pretestVerified('Prova diretta successiva');
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const before = await client.getProject(projectId);
    const eventsBefore = (await client.getProjectEventHistory(projectId, undefined, 100)).events.length;

    // A later L2 check on the same target and revision, answered wrongly.
    await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    const administered = await eventually(() => client.getProject(projectId), (snapshot) => (snapshot.exercises ?? []).some((entry) => entry.exerciseId !== pretestExerciseId && entry.sessionId === activation.refs.sessionId), 'Later check was not administered.', 60_000);
    const later = administered.exercises!.find((entry) => entry.exerciseId !== pretestExerciseId && entry.sessionId === activation.refs.sessionId)!;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: later.exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'INNER JOIN' }] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: later.exerciseId, choice: 'effortful' });
    await eventually(() => client.getExercise(projectId, later.exerciseId), (view) => view.phase === 'evaluated', 'Later check was not evaluated.');

    const after = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.classifications?.t1 !== 'verified_l2', 'The newer direct observation did not change the orientation.');
    expect(after.pretest?.classifications?.t1).not.toBe('verified_l2');
    // The origin (the pretest observation) stays readable next to the newer support.
    expect(JSON.stringify(after.pretest)).toContain(pretestExerciseId);
    // No access is closed and no session disappears.
    expect(after.focus.activeSessionId).toBe(before.focus.activeSessionId);
    expect(after.focus.sessions.map((session) => session.sessionId)).toEqual(before.focus.sessions.map((session) => session.sessionId));
    const newEvents = (await client.getProjectEventHistory(projectId, undefined, 100)).events.slice(eventsBefore);
    expect(newEvents.filter((event) => /revok|access_closed|milestone_removed/.test(event.type))).toEqual([]);
  }, 400_000);

  it('a new revision of a target sends its dependent classification to re-examination without turning the old observation into proof of the new one', async () => {
    const { projectId, pretestExerciseId } = await pretestVerified('Nuova revisione');
    const before = await client.getProject(projectId);
    nextPatch = { operations: [{ type: 'update_target', targetId: 't1', change: { kind: 'same_objective', statement: 'Spiegare una LEFT JOIN e i suoi NULL', requiredLevel: 2 } }] };
    await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, request: 'Precisa l’obiettivo sulle join' });
    const proposed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmapPatch?.status === 'proposed' || snapshot.roadmapPatch?.status === 'failed', 'Patch was not proposed.', 60_000);
    expect(proposed.roadmapPatch?.status).toBe('proposed');
    const confirmed = await fetch(`${environment.baseUrl}/api/projects/${projectId}/commands/confirm_roadmap_patch`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ commandId: newCommandId(), workId: proposed.roadmapPatch!.workId, expectedRoadmapVersion: proposed.roadmap!.version, expectedPatchVersion: proposed.roadmapPatch!.version }),
    });
    expect(confirmed.status).toBe(200);

    const after = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap!.version > before.roadmap!.version, 'Patch was not applied.');
    const revised = after.roadmap!.proposal!.targets.find((target) => target.id === 't1')!;
    expect(revised.revision).not.toBe('1');
    // The old L2 observation is not proof of the new revision: the orientation of t1 is re-examined, not verified.
    expect(after.pretest?.classifications?.t1).not.toBe('verified_l2');
    // The old observation stays in the history, tied to revision 1.
    expect(await client.getExercise(projectId, pretestExerciseId)).toMatchObject({ targetId: 't1', targetRevision: '1', phase: 'evaluated' });
    // Re-examination adds no block on the dependent node: focus and sessions are unchanged.
    expect(after.focus.sessions).toEqual(before.focus.sessions);
  }, 400_000);
});
