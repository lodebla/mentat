// R11: newer direct observations and new revisions correct the pretest orientation without closing accesses; with them, R09's skipped
// offer. Public API only (commands, exercise view, project snapshot, event history) with a controlled provider; Iterazione's pairings are
// read from the database. The patch flow is R10's `confirm_roadmap_patch`.
// The current orientation is exposed as `snapshot.pretest.classifications[targetId]` (values of R09: verified_l2, presumed_known,
// needs_check, unassessed); a target whose revision changed shows a re-examination state other than `verified_l2` for the new revision.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EventHistoryPage } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();
let nextPatch: unknown = null;
let chainRoadmap = false;
let database: DatabaseConnection;
/** Iterazione reads the pairings straight from the database: there is no dashboard for them yet. */
const rows = async <T extends object>(sql: string, values: unknown[]): Promise<T[]> => (await database.pool.query<T>(sql, values)).rows;
/** A project whose pretest verified t1 with one answer and was stopped; each is prepared once, in parallel, and mutated by one test. */
interface Verified { projectId: string; pretestExerciseId: string }
let observed: Verified;
let revised: Verified;
let erased: Verified;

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
// A pretest probe: one short open question at level 2, passed by the reviewer when the answer is `rightAnswer`.
const rightAnswer = 'Tengo tutte le righe della tabella a sinistra';
const probeFor = (targetId: string, sequence: number) => ({
  itemId: `e06-${targetId}-probe-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'easy', level: 2,
  type: 'open_short', prompt: `Che cosa succede alle righe senza corrispondenza? (${sequence})`, referenceAnswer: 'Restano, con NULL a destra.',
  evaluation: { criteria: [{ id: 'c1', text: 'Dice che restano', measurement: 'recall' }, { id: 'c2', text: 'Nomina i NULL', measurement: 'recall' }] },
  estimatedDurationSeconds: 40, version: 1, status: 'draft',
});
let generated = 0;

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 60_000): Promise<T> {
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
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { type: string; text?: string }[] }[] };
        const name = input.tools[0]!.function.name;
        const content = input.messages.findLast((message) => message.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; targetRevision?: string; level?: number; difficultyBand?: string; concept?: object; draft?: object } : {};
        let output: unknown;
        // The chain variant: the pretest starts from the foundations, so it asks the independent root first (roadmap order breaks the
        // tie) and never reaches «basics»; a later direct check on the dependent node is what infers its ancestor.
        if (name === 'propose_roadmap' && chainRoadmap) output = {
          version: '1', concepts: [
            { id: 'aliases', title: 'Alias delle tabelle', estimatedMinutes: 30, prerequisiteIds: [] },
            { id: 'advanced', title: 'Join avanzate', estimatedMinutes: 30, prerequisiteIds: ['basics'] },
            { id: 'basics', title: 'Basi delle join', estimatedMinutes: 30, prerequisiteIds: [] },
          ],
          targets: [
            { id: 'o1', conceptId: 'aliases', revision: '1', statement: 'Usare un alias', requiredLevel: 2 },
            { id: 'a1', conceptId: 'advanced', revision: '1', statement: 'Scegliere la join adatta', requiredLevel: 2 },
            { id: 'b1', conceptId: 'basics', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
          ],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['aliases', 'advanced', 'basics'] }],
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
          // The request names the target and level being prepared; answer with a matching fresh item.
          const targetId = preparation.targetId ?? 't1';
          const level = preparation.level ?? 2;
          const item = preparation.concept ? probeFor(targetId, ++generated) : itemFor(targetId, level, ++generated);
          output = { item: { ...item, targetRevision: preparation.targetRevision ?? '1', ...(preparation.difficultyBand ? { difficultyBand: preparation.difficultyBand } : {}) } };
        }
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else if (name === 'submit_verdict') {
          const met = (typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')).includes(rightAnswer);
          output = { criteria: ['c1', 'c2'].map((id) => ({ id, met, quote: met ? rightAnswer : null })), misconceptions: [], flags: [] };
        }
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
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

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    database = createDatabase(environment.databaseUrl);
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'r11@example.test', password: 'a-long-r11-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
    [observed, revised, erased] = await Promise.all([
      pretestVerified('Prova diretta successiva'),
      pretestVerified('Nuova revisione'),
      pretestVerified('Cancellazione delle osservazioni'),
    ]);
  }, 400_000);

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
    const proposed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap?.status === 'proposed' || snapshot.roadmap?.status === 'failed', 'Roadmap was not proposed.', 120_000);
    expect(proposed.roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    return projectId;
  }

  async function pretestVerified(topic: string): Promise<Verified> {
    const projectId = await approvedProject(topic);
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' });
    const running = await eventually(() => client.getProject(projectId), (snapshot) => Boolean(snapshot.pretest?.currentExerciseId), 'Pretest asked nothing.', 120_000);
    const exerciseId = running.pretest!.currentExerciseId!;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: `${rightAnswer}.` } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Pretest answer was not evaluated.', 120_000);
    await client.stopPretest(projectId, { commandId: newCommandId() });
    const stopped = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.classifications?.t1 === 'verified_l2', 'Pretest did not verify t1.');
    expect(stopped.pretest?.classifications?.t1).toBe('verified_l2');
    return { projectId, pretestExerciseId: exerciseId };
  }

  /**
   * One direct check outside the pretest, in the active session, answered right or wrong (with `value` as the wrong answer). The code
   * chooses its level: a closed level-1 item until the target has a valid pass, then the level-2 completion.
   */
  async function check(projectId: string, sessionId: string, targetId: string, right: boolean, value = right ? 'LEFT JOIN' : 'INNER JOIN'): Promise<string> {
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId });
    const exercise = await client.getExercise(projectId, exerciseId);
    expect(exercise.sessionId).toBe(sessionId);
    const response = exercise.item?.type === 'multiple_choice'
      ? { type: 'multiple_choice' as const, selectedOptionIds: [right ? 'o1' : 'o2'] }
      : { type: 'completion' as const, answers: [{ spaceId: 's1', value }] };
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: right ? 'easy' : 'effortful' });
    await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'The check was not evaluated.');
    return exerciseId;
  }

  /** Every page of the project's event history, newest first. */
  async function historyPages(projectId: string): Promise<EventHistoryPage[]> {
    const pages: EventHistoryPage[] = [];
    for (let before: number | undefined; ;) {
      const page = await client.getProjectEventHistory(projectId, before, 100);
      pages.push(page);
      if (page.nextBefore === undefined || page.nextBefore === null) return pages;
      before = page.nextBefore;
    }
  }

  it('a newer direct observation prevails over the pretest orientation, keeps its origin readable and closes no access; contested, it no longer prevails and its pairing stays as observed (FIXR11×E16)', async () => {
    const { projectId, pretestExerciseId } = observed;
    const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
    const before = await client.getProject(projectId);
    const seqBefore = Math.max(0, ...(await client.getProjectEventHistory(projectId, undefined, 100)).events.map((event) => event.seq));

    // A later L2 check on the same target and revision, answered wrongly.
    const exerciseId = await check(projectId, sessionId, 't1', false);
    const after = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.classifications?.t1 === 'needs_check', 'The newer direct observation did not prevail.');
    // The origin (the pretest observation) stays readable next to the newer support.
    expect(JSON.stringify(after.pretest)).toContain(pretestExerciseId);
    // No access is closed and no session disappears.
    expect(after.focus.activeSessionId).toBe(before.focus.activeSessionId);
    expect(after.focus.sessions.map((session) => session.sessionId)).toEqual(before.focus.sessions.map((session) => session.sessionId));
    const newEvents = (await client.getProjectEventHistory(projectId, undefined, 100)).events.filter((event) => event.seq > seqBefore);
    // The SSE facts of the check carry it to every tab: an evaluation fact for the later exercise, then the snapshot.
    expect(newEvents.some((event) => event.type === 'exercise_evaluation_completed' && event.refs.exerciseId === exerciseId)).toBe(true);
    expect(after.focus.access).toEqual(before.focus.access);
    expect(newEvents.filter((event) => /revok|access_closed|milestone_removed/.test(event.type))).toEqual([]);

    const contested = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/contest_evaluation`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), exerciseId, reason: 'Domanda ambigua' }) });
    expect(contested.status).toBeLessThan(300);

    // R03: only active observations count, so the pretest pass decides again; the contested answer is not support.
    const restored = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.classifications?.t1 === 'verified_l2', 'The contested check still prevails.');
    const t1 = restored.pretest!.orientations.find(({ targetRevisions }) => targetRevisions.some(({ targetId }) => targetId === 't1'))!;
    expect(t1.supportResponses.map(({ source }) => source)).toEqual(['pretest']);
    expect(JSON.stringify(t1)).not.toContain(exerciseId);
    // The pairing records what was met when the check was evaluated; Iterazione reads validity from the contestation.
    const pairings = await rows<{ kind: string; orientation_status: string; observed_verdict: string }>(
      `SELECT c.kind, c.orientation_status, c.observed_verdict FROM orientation_comparisons c JOIN exercise_evidences e ON e.id = c.evidence_id WHERE c.project_id = $1 AND e.exercise_id = $2`, [projectId, exerciseId]);
    expect(pairings).toEqual([{ kind: 'direct', orientation_status: 'verified_l2', observed_verdict: 'fail' }]);
  }, 400_000);

  it('a new revision of a target sends its dependent classification to re-examination without turning the old observation into proof of the new one', async () => {
    const { projectId, pretestExerciseId } = revised;
    const before = await client.getProject(projectId);
    nextPatch = { operations: [{ type: 'update_target', targetId: 't1', change: { kind: 'same_objective', statement: 'Spiegare una LEFT JOIN e i suoi NULL', requiredLevel: 2 } }] };
    await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, request: 'Precisa l’obiettivo sulle join' });
    const proposed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmapPatch?.status === 'proposed' || snapshot.roadmapPatch?.status === 'failed', 'Patch was not proposed.', 120_000);
    expect(proposed.roadmapPatch?.status).toBe('proposed');
    const confirmed = await fetch(`${environment.baseUrl}/api/projects/${projectId}/commands/confirm_roadmap_patch`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ commandId: newCommandId(), workId: proposed.roadmapPatch!.workId, expectedRoadmapVersion: proposed.roadmap!.version, expectedPatchVersion: proposed.roadmapPatch!.version }),
    });
    expect(confirmed.status).toBe(200);

    const after = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap!.version > before.roadmap!.version, 'Patch was not applied.');
    const revisedTarget = after.roadmap!.proposal!.targets.find((target) => target.id === 't1')!;
    expect(revisedTarget.revision).not.toBe('1');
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

  it('a lost support re-examines the dependent inference and a new direct support rebuilds it, keeping accesses; every pairing is kept for Iterazione', async () => {
    chainRoadmap = true;
    let projectId = '';
    let pretestExerciseId = '';
    try {
      projectId = await approvedProject('Inferenze ricostruite');
      await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
      await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' });
      const running = await eventually(() => client.getProject(projectId), (snapshot) => Boolean(snapshot.pretest?.currentExerciseId), 'Pretest asked nothing.', 120_000);
      expect(running.pretest!.currentTargetId).toBe('o1');
      pretestExerciseId = running.pretest!.currentExerciseId!;
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: pretestExerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: `${rightAnswer}.` } } });
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: pretestExerciseId, choice: 'easy' });
      await eventually(() => client.getExercise(projectId, pretestExerciseId), (view) => view.phase === 'evaluated', 'Pretest answer was not evaluated.');
      await client.stopPretest(projectId, { commandId: newCommandId() });
    } finally { chainRoadmap = false; }
    // Studying the dependent node: its access stays whatever the orientation becomes.
    const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'advanced', access: 'learner_request' })).refs.sessionId!;
    // A right check after the pretest began is a direct observation of «advanced»: the never asked «basics» is inferred from it. The
    // learner already passed a1 at level 1, so the code asks the check at level 2.
    await seedStudyPass(environment.databaseUrl, { projectId, targetId: 'a1' });
    const firstCheck = await check(projectId, sessionId, 'a1', true);
    const oriented = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.classifications?.b1 === 'presumed_known', 'The ancestor was not inferred.');
    expect(oriented.pretest!.classifications.a1).toBe('verified_l2');
    const before = await client.getProject(projectId);

    // A later wrong check on a1 prevails: the descendant needs a check and the inference on «basics» loses its support.
    await check(projectId, sessionId, 'a1', false);
    const lost = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.classifications?.a1 === 'needs_check', 'The newer check did not prevail.');
    expect(lost.pretest!.classifications.b1).not.toBe('presumed_known');
    expect(lost.pretest!.orientations.some((orientation) => orientation.origin === 'inferred')).toBe(false);
    const direct = lost.pretest!.orientations.find((orientation) => orientation.conceptId === 'advanced')!;
    expect(direct.supersededResponses?.map(({ administrationId, source }) => [administrationId, source])).toEqual([[firstCheck, 'exercise']]);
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
    // A pairing needs a level-2 check (an L1 check meets no orientation): b1's level-1 pass is already recorded.
    await seedStudyPass(environment.databaseUrl, { projectId, targetId: 'b1' });
    const basicsCheck = await check(projectId, basicsSession, 'b1', false);
    const pairings = await rows<{ target_id: string; target_revision: string; kind: string; orientation_status: string | null; observed_verdict: string; exercise_id: string }>(
      `SELECT c.target_id, c.target_revision, c.kind, c.orientation_status, c.observed_verdict, e.exercise_id FROM orientation_comparisons c
       JOIN exercise_evidences e ON e.id = c.evidence_id JOIN exercise_evaluation_runs r ON r.id = e.evaluation_run_id JOIN work_items w ON w.id = r.work_id
       WHERE c.project_id = $1 ORDER BY w.completed_seq`, [projectId]);
    expect(pairings.map(({ target_id, target_revision, kind, orientation_status, observed_verdict }) => [target_id, target_revision, kind, orientation_status, observed_verdict])).toEqual([
      ['a1', '1', 'unverified', null, 'pass'],
      ['a1', '1', 'direct', 'verified_l2', 'fail'],
      ['a1', '1', 'direct', 'needs_check', 'pass'],
      ['b1', '1', 'inferred', 'presumed_known', 'fail'],
    ]);
    expect(pairings[0]!.exercise_id).toBe(firstCheck);
    expect(pairings.at(-1)!.exercise_id).toBe(basicsCheck);
    // The pretest answer itself is the orientation, not a pairing.
    expect(pairings.some(({ exercise_id }) => exercise_id === pretestExerciseId)).toBe(false);
  }, 600_000);

  it('offers the pretest once and remembers its skip; a skipped pretest and an ignored advice are no discrepancy: later checks are kept as unverified cases, with telemetry off', async () => {
    const projectId = await approvedProject('Pretest saltato');
    const offered = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
    // One short question per node with targets: two at most.
    expect(JSON.stringify(offered.pretest)).toContain('al massimo 2 domande brevi, una per nodo: puoi fermarti quando vuoi');
    // The same skip command twice is one choice.
    const skip = { commandId: newCommandId(), choice: 'skip' as const };
    await client.choosePretest(projectId, skip);
    await client.choosePretest(projectId, skip);
    const telemetry = await client.getTelemetryPreferences();
    expect(telemetry.authorized).toEqual({ diagnostics: false, quality: false, content: false });
    const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
    // A pairing needs a level-2 check (an L1 check meets no orientation): t1's level-1 pass is already recorded.
    await seedStudyPass(environment.databaseUrl, { projectId, targetId: 't1' });
    const checkId = await check(projectId, sessionId, 't1', false);
    const pairings = await rows<{ kind: string; orientation_status: string | null; observed_verdict: string }>(
      'SELECT kind, orientation_status, observed_verdict FROM orientation_comparisons WHERE project_id = $1', [projectId]);
    expect(pairings).toEqual([{ kind: 'unverified', orientation_status: null, observed_verdict: 'fail' }]);
    const snapshot = await client.getProject(projectId);
    expect(snapshot.pretest?.status).toBe('skipped');
    expect(snapshot.pretest?.currentExerciseId ?? null).toBeNull();
    expect(snapshot.pretest?.classifications).toEqual({});
    // Since the skip the pretest administered nothing (the only administration is the later check), and the offer is not proposed again.
    const events = (await historyPages(projectId)).flatMap((page) => page.events);
    expect(events.filter((event) => event.type === 'exercise_administered').map((event) => event.refs.exerciseId)).toEqual([checkId]);
    expect(events.filter((event) => event.type.startsWith('pretest') && JSON.stringify(event.data).includes('offered'))).toHaveLength(1);
  }, 400_000);

  it('erasing a session removes its answers also where the orientation copied them, as current or superseded support (FIXR11)', async () => {
    const { projectId } = erased;
    const sentinel = 'SENTINELLA-FIXR11';
    const historyText = async () => JSON.stringify(await historyPages(projectId));
    const askPatch = async (request: string) => {
      const current = await client.getProject(projectId);
      nextPatch = { operations: [{ type: 'remove_prerequisite', conceptId: 'subqueries', prerequisiteId: 'joins' }] };
      await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: current.roadmap!.version, ...(current.roadmapPatch ? { expectedPatchVersion: current.roadmapPatch.version } : {}), request });
      await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmapPatch?.version === (current.roadmapPatch?.version ?? 0) + 1 && snapshot.roadmapPatch.status !== 'pending', 'Patch was not proposed.', 120_000);
    };
    // Session A answers a later check with the sentinel: the orientation now rests on it, and a snapshot fact copies it.
    const sessionA = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
    await check(projectId, sessionA, 't1', false, sentinel);
    const current = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.classifications?.t1 === 'needs_check', 'The check did not prevail.');
    expect(JSON.stringify(current.pretest!.orientations.map(({ supportResponses }) => supportResponses))).toContain(sentinel);
    await askPatch('Prima copia');
    // Session B passes the same target: A's answer becomes superseded support, and another snapshot fact copies it.
    const sessionB = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: (await client.getProject(projectId)).focus.activationVersion, nodeId: 'joins' })).refs.sessionId!;
    expect(sessionB).not.toBe(sessionA);
    // The failed check turned the orientation to needs_check, so the ladder starts again from level 1: the learner's level-1 pass is
    // already recorded, and the check that can verify t1 again is at level 2.
    await seedStudyPass(environment.databaseUrl, { projectId, targetId: 't1' });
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
