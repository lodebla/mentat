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
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
const providerCalls: string[] = [];
let endpointCredentialId = '';
const performanceId = crypto.randomUUID();
let nextPatch: unknown = null;
let chainRoadmap = false;
let database: DatabaseConnection;
/** Iterazione reads the pairings straight from the database: there is no dashboard for them yet. */
const rows = async <T extends object>(sql: string, values: unknown[]): Promise<T[]> => (await database.pool.query<T>(sql, values)).rows;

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
    const seqBefore = Math.max(0, ...(await client.getProjectEventHistory(projectId, undefined, 100)).events.map((event) => event.seq));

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
    const newEvents = (await client.getProjectEventHistory(projectId, undefined, 100)).events.filter((event) => event.seq > seqBefore);
    // The SSE facts of the check carry it to every tab: an evaluation fact for the later exercise, then the snapshot.
    expect(newEvents.some((event) => event.type === 'exercise_evaluation_completed' && event.refs.exerciseId === later.exerciseId)).toBe(true);
    expect(after.focus.access).toEqual(before.focus.access);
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
    // Re-examination, not a negative verdict: t1 is unassessed for its new revision (no block), and the same backend signal
    // the map shows as «da riconfermare» names it (one notion, from the learning projection).
    expect(after.pretest?.classifications?.t1).toBe('unassessed');
    expect(after.focus.availability.find((entry) => entry.conceptId === 'joins')!.reconfirmTargetIds).toEqual(['t1']);
    // The SSE fact of the commit already carries the re-examined orientation.
    const applied = (await client.getProjectEventHistory(projectId, undefined, 100)).events.find((event) => event.type === 'roadmap_patch_applied')!;
    expect((applied.data as { pretest?: { classifications?: Record<string, string> } }).pretest?.classifications?.t1).toBe('unassessed');
    // The old observation stays in the history, tied to revision 1.
    expect(await client.getExercise(projectId, pretestExerciseId)).toMatchObject({ targetId: 't1', targetRevision: '1', phase: 'evaluated' });
    // Re-examination adds no block and closes nothing: focus, sessions, accesses and milestones are unchanged.
    expect(after.focus.sessions).toEqual(before.focus.sessions);
    expect(after.focus.access).toEqual(before.focus.access);
    expect(after.focus.availability.find((entry) => entry.conceptId === 'joins')!.learnedTargetCount)
      .toBe(before.focus.availability.find((entry) => entry.conceptId === 'joins')!.learnedTargetCount);
    expect(after.focus.availability.find((entry) => entry.conceptId === 'subqueries')!.availability)
      .toBe(before.focus.availability.find((entry) => entry.conceptId === 'subqueries')!.availability);
  }, 400_000);

  /** One direct check outside the pretest, in the active session, answered right or wrong. */
  async function check(projectId: string, sessionId: string, targetId: string, right: boolean): Promise<string> {
    const known = new Set(((await client.getProject(projectId)).exercises ?? []).map(({ exerciseId }) => exerciseId));
    await client.administerExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
    const shown = await eventually(() => client.getProject(projectId), (snapshot) => (snapshot.exercises ?? []).some((entry) => !known.has(entry.exerciseId) && entry.sessionId === sessionId), 'The check was not administered.', 60_000);
    const exerciseId = shown.exercises!.find((entry) => !known.has(entry.exerciseId) && entry.sessionId === sessionId)!.exerciseId;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: right ? 'LEFT JOIN' : 'INNER JOIN' }] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: right ? 'easy' : 'effortful' });
    await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'The check was not evaluated.');
    return exerciseId;
  }

  it('a contested later check no longer prevails: the orientation returns to what the remaining observations say, the pairing stays as observed (FIXR11×E16)', async () => {
    const { projectId } = await pretestVerified('Prova contestata');
    const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
    const exerciseId = await check(projectId, sessionId, 't1', false);
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.classifications?.t1 === 'needs_check', 'The later check did not prevail.');

    const contested = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/contest_evaluation`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), exerciseId, reason: 'Domanda ambigua' }) });
    expect(contested.status).toBeLessThan(300);

    // R03: only active observations count, so the pretest pass decides again; the contested answer is not support.
    const after = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.classifications?.t1 === 'verified_l2', 'The contested check still prevails.');
    const t1 = after.pretest!.orientations.find(({ targetRevisions }) => targetRevisions.some(({ targetId }) => targetId === 't1'))!;
    expect(t1.supportResponses.map(({ source }) => source)).toEqual(['pretest']);
    expect(JSON.stringify(t1)).not.toContain(exerciseId);
    // The pairing records what was met when the check was evaluated; Iterazione reads validity from the contestation.
    const pairings = await rows<{ kind: string; orientation_status: string; observed_verdict: string }>(
      `SELECT c.kind, c.orientation_status, c.observed_verdict FROM orientation_comparisons c JOIN exercise_evidences e ON e.id = c.evidence_id WHERE c.project_id = $1 AND e.exercise_id = $2`, [projectId, exerciseId]);
    expect(pairings).toEqual([{ kind: 'direct', orientation_status: 'verified_l2', observed_verdict: 'fail' }]);
  }, 400_000);

  it('a lost support re-examines the dependent inference and a new direct support rebuilds it, keeping accesses; every pairing is kept for Iterazione', async () => {
    chainRoadmap = true;
    let projectId = '';
    let pretestExerciseId = '';
    try {
      projectId = await approvedProject('Inferenze ricostruite');
      await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
      await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' });
      const running = await eventually(() => client.getProject(projectId), (snapshot) => Boolean(snapshot.pretest?.currentExerciseId), 'Pretest asked nothing.', 60_000);
      expect(running.pretest!.currentTargetId).toBe('a1');
      pretestExerciseId = running.pretest!.currentExerciseId!;
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: pretestExerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: pretestExerciseId, choice: 'easy' });
      await eventually(() => client.getExercise(projectId, pretestExerciseId), (view) => view.phase === 'evaluated', 'Pretest answer was not evaluated.');
      await client.stopPretest(projectId, { commandId: newCommandId() });
    } finally { chainRoadmap = false; }
    const oriented = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.classifications?.b1 === 'presumed_known', 'The ancestor was not inferred.');
    expect(oriented.pretest!.classifications.a1).toBe('verified_l2');
    // Studying the dependent node: its access stays whatever the orientation becomes.
    const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'advanced', access: 'learner_request' })).refs.sessionId!;
    const before = await client.getProject(projectId);

    // A later wrong check on a1 prevails: the descendant needs a check and the inference on «basics» loses its support.
    await check(projectId, sessionId, 'a1', false);
    const lost = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.classifications?.a1 === 'needs_check', 'The newer check did not prevail.');
    expect(lost.pretest!.classifications.b1).not.toBe('presumed_known');
    expect(lost.pretest!.orientations.some((orientation) => orientation.origin === 'inferred')).toBe(false);
    const direct = lost.pretest!.orientations.find((orientation) => orientation.conceptId === 'advanced')!;
    expect(direct.supersededResponses?.map(({ administrationId, source }) => [administrationId, source])).toEqual([[pretestExerciseId, 'pretest']]);
    expect(lost.focus.access).toEqual(before.focus.access);
    expect(lost.focus.activeSessionId).toBe(sessionId);
    // needs_check adds no block: what was available stays available.
    expect(lost.focus.availability.map(({ conceptId, availability }) => [conceptId, availability])).toEqual(before.focus.availability.map(({ conceptId, availability }) => [conceptId, availability]));

    // A still later right check rebuilds the inference on the new direct support; presumption creates no evidence and no learned.
    await check(projectId, sessionId, 'a1', true);
    const rebuilt = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.classifications?.b1 === 'presumed_known', 'The inference was not rebuilt.');
    expect(rebuilt.pretest!.classifications.a1).toBe('verified_l2');
    const inferred = rebuilt.pretest!.orientations.find((orientation) => orientation.conceptId === 'basics' && orientation.origin === 'inferred')!;
    expect(inferred.supportEvidenceIds).not.toEqual(oriented.pretest!.orientations.find((orientation) => orientation.conceptId === 'basics')!.supportEvidenceIds);
    expect(rebuilt.focus.availability.find((entry) => entry.conceptId === 'basics')).toMatchObject({ progress: 'unseen', learnedTargetCount: 0 });

    // Every check is paired with the orientation it met, on the same target and revision: direct observations and inferences apart.
    const versionNow = rebuilt.focus.activationVersion;
    const basicsSession = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: versionNow, nodeId: 'basics' })).refs.sessionId!;
    const basicsCheck = await check(projectId, basicsSession, 'b1', false);
    const pairings = await rows<{ target_id: string; target_revision: string; kind: string; orientation_status: string | null; observed_verdict: string; exercise_id: string }>(
      `SELECT c.target_id, c.target_revision, c.kind, c.orientation_status, c.observed_verdict, e.exercise_id FROM orientation_comparisons c
       JOIN exercise_evidences e ON e.id = c.evidence_id JOIN exercise_evaluation_runs r ON r.id = e.evaluation_run_id JOIN work_items w ON w.id = r.work_id
       WHERE c.project_id = $1 ORDER BY w.completed_seq`, [projectId]);
    expect(pairings.map(({ target_id, target_revision, kind, orientation_status, observed_verdict }) => [target_id, target_revision, kind, orientation_status, observed_verdict])).toEqual([
      ['a1', '1', 'direct', 'verified_l2', 'fail'],
      ['a1', '1', 'direct', 'needs_check', 'pass'],
      ['b1', '1', 'inferred', 'presumed_known', 'fail'],
    ]);
    expect(pairings.at(-1)!.exercise_id).toBe(basicsCheck);
    // The pretest answer itself is the orientation, not a pairing.
    expect(pairings.some(({ exercise_id }) => exercise_id === pretestExerciseId)).toBe(false);
  }, 600_000);

  it('a skipped pretest and an ignored advice are no discrepancy: later checks are kept as unverified cases, with telemetry off', async () => {
    const projectId = await approvedProject('Pretest saltato');
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'skip' });
    const telemetry = await client.getTelemetryPreferences();
    expect(telemetry.authorized).toEqual({ diagnostics: false, quality: false, content: false });
    const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
    await check(projectId, sessionId, 't1', false);
    const pairings = await rows<{ kind: string; orientation_status: string | null; observed_verdict: string }>(
      'SELECT kind, orientation_status, observed_verdict FROM orientation_comparisons WHERE project_id = $1', [projectId]);
    expect(pairings).toEqual([{ kind: 'unverified', orientation_status: null, observed_verdict: 'fail' }]);
    const snapshot = await client.getProject(projectId);
    expect(snapshot.pretest?.status).toBe('skipped');
    expect(snapshot.pretest?.classifications).toEqual({});
  }, 400_000);

  it('erasing a session removes its answers also where the orientation copied them, as current or superseded support (FIXR11)', async () => {
    const { projectId } = await pretestVerified('Cancellazione delle osservazioni');
    const sentinel = 'SENTINELLA-FIXR11';
    const historyText = async () => {
      const pages: unknown[] = [];
      for (let before: number | undefined; ;) {
        const page = await client.getProjectEventHistory(projectId, before, 100);
        pages.push(page);
        if (page.nextBefore === undefined || page.nextBefore === null) break;
        before = page.nextBefore;
      }
      return JSON.stringify(pages);
    };
    const askPatch = async (request: string) => {
      const current = await client.getProject(projectId);
      nextPatch = { operations: [{ type: 'remove_prerequisite', conceptId: 'subqueries', prerequisiteId: 'joins' }] };
      await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: current.roadmap!.version, ...(current.roadmapPatch ? { expectedPatchVersion: current.roadmapPatch.version } : {}), request });
      await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmapPatch?.version === (current.roadmapPatch?.version ?? 0) + 1 && snapshot.roadmapPatch.status !== 'pending', 'Patch was not proposed.', 60_000);
    };
    // Session A answers a later check with the sentinel: the orientation now rests on it, and a snapshot fact copies it.
    const sessionA = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
    const known = new Set(((await client.getProject(projectId)).exercises ?? []).map(({ exerciseId }) => exerciseId));
    await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    const shown = await eventually(() => client.getProject(projectId), (snapshot) => (snapshot.exercises ?? []).some((entry) => !known.has(entry.exerciseId) && entry.sessionId === sessionA), 'The check was not administered.', 60_000);
    const exerciseId = shown.exercises!.find((entry) => !known.has(entry.exerciseId) && entry.sessionId === sessionA)!.exerciseId;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: sentinel }] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
    await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'The check was not evaluated.');
    const current = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.classifications?.t1 === 'needs_check', 'The check did not prevail.');
    expect(JSON.stringify(current.pretest!.orientations.map(({ supportResponses }) => supportResponses))).toContain(sentinel);
    await askPatch('Prima copia');
    // Session B passes the same target: A's answer becomes superseded support, and another snapshot fact copies it.
    const sessionB = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: (await client.getProject(projectId)).focus.activationVersion, nodeId: 'joins' })).refs.sessionId!;
    expect(sessionB).not.toBe(sessionA);
    await check(projectId, sessionB, 't1', true);
    const superseded = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.classifications?.t1 === 'verified_l2', 'The later pass did not prevail.');
    expect(JSON.stringify(superseded.pretest!.orientations.map(({ supersededResponses }) => supersededResponses))).toContain(sentinel);
    await askPatch('Seconda copia');
    expect(await historyText()).toContain(sentinel);

    await environment.runCli(['erase', '--session', sessionA]);

    expect(await historyText(), 'an answer of the erased session survives in the history').not.toContain(sentinel);
    expect(JSON.stringify(await client.getProject(projectId))).not.toContain(sentinel);
  }, 600_000);
});
