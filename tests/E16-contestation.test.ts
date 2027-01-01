// E16 in depth, from the outside (POST, snapshot, history) and with Postgres, web and worker: a late contestation recalculates Elo and
// memory in the commit of its event, leaves every original fact as it was, and revokes nothing; a contested attempt supports no new
// access (FIXE16). The Reviewer is a controlled provider.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectSnapshot } from '../packages/contract/src/index';
import { advanceContestationReply, contestEvaluation, createDatabase, getModelConfiguration, openContestationReplies, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administerExercise, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();
const tutorScript: object[] = [];
const explanation = 'La chiave identifica un solo cliente. Confronta il suo valore con quello riportato nell’ordine.';
const explanationInputs: string[] = [];
let brokenExplanations = 0;
/** FIXE16: the project whose confirmed performance carries this statement gets a roadmap with a prerequisite chain and completion items. */
const chainStatement = 'Scrivere query con accesso contestato';
const chainTargets = ['p1', 'p2', 'p3', 'o1'];
let generated = 0;

/** What the Reviewer answers: both criteria met (quoting the open answer), none met, or a reply that is not a verdict (a technical failure). */
let verdictMode: 'pass' | 'fail' | 'broken' = 'pass';

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const closedItem = (itemId: string) => ({
  itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: `Domanda ${itemId}: quale join conserva le righe senza corrispondenza a sinistra?`,
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
});
const openItem = (itemId: string) => ({
  itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
  level: 2, type: 'open_short', prompt: `Scenario ${itemId}: spiega perché un ordine ha un solo cliente.`, referenceAnswer: `Soluzione ${itemId}: la chiave del cliente.`,
  evaluation: { criteria: [{ id: 'c1', text: 'Parla della chiave del cliente', measurement: 'recall' }, { id: 'c2', text: 'Dice che il cliente è uno solo', measurement: 'recall' }] },
  estimatedDurationSeconds: 60, version: 1, status: 'draft',
});
const chainItem = (targetId: string, level: number, sequence: number) => level === 1
  ? { itemId: `fixe16-${targetId}-l1-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
      level: 1, type: 'multiple_choice', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
      options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
      estimatedDurationSeconds: 45, version: 1, status: 'draft' }
  : { itemId: `fixe16-${targetId}-l2-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
      level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
      ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
      estimatedDurationSeconds: 45, version: 1, status: 'draft' };

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(100);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

// A project with two independent nodes, a pool, an active session on «joins» and one administered exercise at the given step of the
// ladder of «t1» (level 2 after a valid level 1 pass, `seeded`).
async function administered(topic: string, level: 1 | 2): Promise<{ id: string; sessionId: string; exerciseId: string; seeded: string | null }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join e subquery', expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
  const seeded = level === 2 ? await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1' }) : null;
  const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  const sessionId = activation.refs.sessionId!;
  tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } });
  await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
  const view = await eventually(() => client.getProject(id), (snapshot) => (snapshot.exercises ?? []).some(({ exerciseId }) => exerciseId !== seeded), 'Exercise missing.');
  return { id, sessionId, seeded, exerciseId: view.exercises!.find(({ exerciseId }) => exerciseId !== seeded)!.exerciseId };
}

const openAnswer = { kind: 'answer', response: { type: 'open_short', text: 'Ogni ordine ha una sola chiave del cliente.' } } as const;

interface LearningView {
  concessions: { targetLearned: { targetId: string }[] };
  projections: {
    evidenceValidity: { evidenceId: string; validity: string }[];
    targets: { targetId: string; progress: string; needsVerification: boolean; support: { evidenceIds: string[]; qualifyingEvidenceIds: string[] } }[];
  };
}
const learningOf = async (id: string) => (await client.getProject(id)).learning as unknown as LearningView;
async function allEventsOf(id: string) {
  const events = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(id, before, 100);
    events.push(...page.events);
    if (page.nextBefore === null) return events;
    before = page.nextBefore;
  }
}
const rows = async <T extends object>(sql: string, params: unknown[]) => (await database.pool.query<T>(sql, params)).rows;

const answeredWithDifficulty = async (id: string, exerciseId: string, answer: typeof openAnswer) => {
  await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer });
  await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
  await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
};


describe('E16: contesting a grade in depth', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        let name = input.tools[0]!.function.name;
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(text) as { itemId?: string; level?: number; targetId?: string; targetRevision?: string; difficultyBand?: string; draft?: object }
          : {} as { itemId?: string; level?: number; targetId?: string; targetRevision?: string; difficultyBand?: string; draft?: object };
        let output: unknown;
        if (name === 'propose_roadmap' && text.includes(chainStatement)) output = {
          version: '1', concepts: [
            { id: 'basics', title: 'Basi delle join', estimatedMinutes: 30, prerequisiteIds: [] },
            { id: 'outer', title: 'Join esterne', estimatedMinutes: 30, prerequisiteIds: ['basics'] },
          ],
          targets: [
            { id: 'p1', conceptId: 'basics', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
            { id: 'p2', conceptId: 'basics', revision: '1', statement: 'Scegliere le colonne di unione', requiredLevel: 2 },
            { id: 'p3', conceptId: 'basics', revision: '1', statement: 'Leggere il risultato di una join', requiredLevel: 2 },
            { id: 'o1', conceptId: 'outer', revision: '1', statement: 'Usare una LEFT JOIN', requiredLevel: 2 },
          ],
          performances: [{ id: performanceId, description: chainStatement, conceptIds: ['basics', 'outer'] }],
        };
        else if (name === 'propose_roadmap') output = {
          version: '1',
          concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [
            { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
            { id: 't2', conceptId: 'subquery', revision: '1', statement: 'Spiegare una subquery', requiredLevel: 2 },
          ],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery'] }],
        };
        else if (name === 'explain_contestation') {
          explanationInputs.push(text);
          if (brokenExplanations > 0) {
            brokenExplanations -= 1;
            name = 'submit_verdict';
          }
          output = { message: explanation };
        }
        else if (input.model === 'tutor') {
          // The return turn after an evaluation (its context carries the `evento`) never takes a scripted step meant for the next action.
          const next = (text.includes('"evento":') ? undefined : tutorScript.shift()) ?? { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } } };
          name = (next as { name: string }).name;
          output = (next as { args: object }).args;
        }
        else if (name === 'submit_exercise_draft' && preparation.targetId && chainTargets.includes(preparation.targetId)) {
          output = { item: { ...chainItem(preparation.targetId, preparation.level ?? 2, ++generated), targetRevision: preparation.targetRevision ?? '1', ...(preparation.difficultyBand ? { difficultyBand: preparation.difficultyBand } : {}) } };
        }
        else if (name === 'submit_exercise_draft') output = { item: preparation.level === 2 ? openItem(preparation.itemId!) : closedItem(preparation.itemId!) };
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else if (name === 'submit_verdict') {
          if (verdictMode === 'broken') name = 'wrong_tool';
          output = verdictMode === 'pass'
            ? { criteria: [{ id: 'c1', met: true, quote: 'chiave del cliente' }, { id: 'c2', met: true, quote: 'una sola' }], misconceptions: [], flags: [] }
            : { criteria: [{ id: 'c1', met: false, quote: null }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] };
        }
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
        if (name === 'explain_contestation') response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"tutor","choices":[],"usage":{"prompt_tokens":700,"completion_tokens":31,"cost_usd":0.0125}}\n\n');
        response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
        response.end('data: [DONE]\n\n');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Provider not listening');

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e16-depth@example.test', password: 'a-long-e16-depth-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server) { server.closeAllConnections(); const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  const contest = (id: string, body: object) => authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/commands/contest_evaluation`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  /** Answers, waits for the evaluation and for the Tutor's return turn, so that the next turn of the session starts from an idle conversation. */
  async function evaluate(id: string, exerciseId: string) {
    const entries = (await client.getProject(id)).conversation?.entries.length ?? 0;
    await answeredWithDifficulty(id, exerciseId, openAnswer);
    const view = await eventually(() => client.getExercise(id, exerciseId), (exercise) => exercise.phase === 'evaluated', 'Evaluation did not complete.');
    if (view.phase !== 'evaluated') throw new Error('not evaluated');
    await eventually(() => client.getProject(id), ({ conversation }) => (conversation?.entries.length ?? 0) > entries && conversation?.status === 'idle', 'The return turn did not end.');
    return view;
  }

  async function anotherExercise(id: string, sessionId: string, known: string[]): Promise<string> {
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Un’altra prova.' } } });
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Un’altra prova.' });
    const snapshot = await eventually(() => client.getProject(id), (project) => (project.exercises ?? []).some((entry) => !known.includes(entry.exerciseId)), 'The second exercise is missing.');
    return snapshot.exercises!.find((entry) => !known.includes(entry.exerciseId))!.exerciseId;
  }

  const factsOf = async (exerciseId: string) => ({
    evidence: await rows('SELECT to_jsonb(e) AS row FROM exercise_evidences e WHERE exercise_id = $1', [exerciseId]),
    administration: await rows('SELECT item, answer, elo_prediction, elo_update FROM exercise_administrations WHERE id = $1', [exerciseId]),
  });

  it('the only support of a learned target is contested: the learned fact and access stay, the target asks for a new verification, the original facts are untouched', async () => {
    verdictMode = 'pass';
    const { id, sessionId, exerciseId } = await administered('Contestazione unico supporto', 2);
    const evaluated = await evaluate(id, exerciseId);
    const evidenceId = evaluated.evidence.evidenceId;
    const before = { facts: await factsOf(exerciseId), learning: await learningOf(id), focus: (await client.getProject(id)).focus };
    const sessionsOf = (focus: ProjectSnapshot['focus']) => focus.sessions.map((session) => ({ ...session, activities: session.activities.length }));
    expect(before.learning.concessions.targetLearned.map((fact) => fact.targetId)).toContain('t1');
    expect(before.learning.projections.targets.find((target) => target.targetId === 't1')).toMatchObject({ needsVerification: false, support: { qualifyingEvidenceIds: [evidenceId] } });

    // Concurrent commands: the same command twice (one answer for both) and another id; the evidence is excluded once, with one event and one replacement.
    const command = { commandId: newCommandId(), exerciseId, reason: 'Ho risposto bene ma il voto non lo dice' };
    const [first, repeated, other] = await Promise.all([contest(id, command), contest(id, command), contest(id, { ...command, commandId: newCommandId() })]);
    for (const response of [first, other]) expect(response.status).toBeLessThan(300);
    expect(await repeated.json()).toEqual(await first.json());
    const itemId = evaluated.item!.itemId;
    const replaced = await eventually(() => client.getProject(id), (project) => (project.exercisePreparations ?? []).some((entry) => entry.replacesItemId === itemId), 'No replacement was queued.');
    expect((replaced.exercisePreparations ?? []).filter((entry) => entry.replacesItemId === itemId && !entry.retryOfWorkId)).toHaveLength(1);
    expect(replaced.exercisePreparations?.find((entry) => entry.itemId === itemId)?.retirement).toMatchObject({ reason: 'contested' });
    // The exercise shows the outcome as contested without rewriting the original answer and verdict.
    const contestedView = await eventually(() => client.getExercise(id, exerciseId),
      (exercise) => exercise.phase === 'evaluated' && exercise.contestation?.reply?.status === 'answered', 'Missing explanation of the contestation.');
    expect(contestedView).toMatchObject({ contestation: { reply: { status: 'answered', message: explanation } } });
    const inputs = explanationInputs.filter((text) => text.includes(command.reason));
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toContain(openAnswer.response.text);
    expect(inputs[0]).toContain('Dice che il cliente è uno solo');
    expect(inputs[0]).toContain('"quote":"chiave del cliente"');
    expect(inputs[0]).not.toMatch(/reviewerVersion|knowledgeTarget|detail|una prova\./i);
    const costs = (await client.getProjectCosts(id)).sessions.find((entry) => entry.sessionId === sessionId)!;
    expect(costs.callList.filter((call) => call.role === 'tutor' && call.provenance === 'provider_reported')).toEqual([
      expect.objectContaining({ usd: 0.0125, tokens: expect.objectContaining({ input: 700, output: 31 }) }),
    ]);
    expect(contestedView).toMatchObject({ phase: 'evaluated', evidence: { evidenceId, outcome: 'pass' }, answer: openAnswer });

    expect(await factsOf(exerciseId)).toEqual(before.facts);
    const contestations = await rows<{ event_id: string; reason: string | null; cause_note: string | null; reference_status: string; case_record: unknown }>('SELECT * FROM evidence_contestations WHERE evidence_id = $1', [evidenceId]);
    expect(contestations).toHaveLength(1);
    expect(contestations[0]).toMatchObject({ cause_note: 'causa non distinta: criteri o Reviewer', reference_status: 'awaiting_human_review' });
    expect(contestations[0]!.reason).toBe('Ho risposto bene ma il voto non lo dice');
    // The case keeps exercise, answer, verdict and reason for the human queue.
    const caseText = JSON.stringify(contestations[0]!.case_record);
    for (const part of ['Scenario', 'chiave del cliente', 'Ho risposto bene ma il voto non lo dice', 'pass']) expect(caseText).toContain(part);

    const after = await learningOf(id);
    expect(after.projections.evidenceValidity).toContainEqual(expect.objectContaining({ evidenceId, validity: 'contested' }));
    // Nothing acquired is revoked, nothing is given: the learned concession stays, the attempt stays counted, the target is to be verified again.
    expect(after.concessions.targetLearned.map((fact) => fact.targetId)).toContain('t1');
    // The seeded level 1 pass stays among the evidence of t1, as it was before.
    const supportBefore = before.learning.projections.targets.find((target) => target.targetId === 't1')!.support.evidenceIds;
    expect(supportBefore).toContain(evidenceId);
    expect(after.projections.targets.find((target) => target.targetId === 't1')).toMatchObject({ needsVerification: true, support: { evidenceIds: supportBefore, qualifyingEvidenceIds: [] } });
    const focus = (await client.getProject(id)).focus;
    expect(focus.access).toEqual(before.focus.access);
    expect(sessionsOf(focus)).toEqual(sessionsOf(before.focus));
    // Availability and progress are as they were; the only change is that the target now appears among those to be reconfirmed.
    const withoutReconfirm = (availability: typeof focus.availability) => availability.map((node) => ({ ...node, reconfirmTargetIds: [] }));
    expect(withoutReconfirm(focus.availability)).toEqual(withoutReconfirm(before.focus.availability));
    expect(before.focus.availability.find((node) => node.conceptId === 'joins')?.reconfirmTargetIds).toEqual([]);
    expect(focus.availability.find((node) => node.conceptId === 'joins')).toMatchObject({ progress: 'learned', learnedTargetCount: 1, reconfirmTargetIds: ['t1'] });

    // Elo is recalculated as a fact of its own, over what is still valid (nothing); the memory snapshot is written in the event's commit.
    const recalculations = await rows<{ caused_by_evidence_id: string; event_id: string; state: { observations: number } }>('SELECT * FROM elo_recalculations WHERE project_id = $1', [id]);
    expect(recalculations).toHaveLength(1);
    expect(recalculations[0]).toMatchObject({ caused_by_evidence_id: evidenceId, event_id: contestations[0]!.event_id });
    expect(recalculations[0]!.state.observations).toBe(0);
    const snapshots = await rows<{ event_id: string; target_id: string; target_revision: string; memory: object; policy: object }>('SELECT * FROM memory_snapshots WHERE exercise_id = $1 ORDER BY event_seq', [exerciseId]);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]).toMatchObject({ event_id: contestations[0]!.event_id, target_id: 't1', target_revision: '1' });
    expect(snapshots[1]!.memory).not.toEqual(snapshots[0]!.memory);
    expect(snapshots[1]!.policy).toEqual(snapshots[0]!.policy);
    const events = await allEventsOf(id);
    expect(events.filter((event) => /contest/.test(event.type) && JSON.stringify(event).includes(evidenceId))).toHaveLength(1);
    expect(events.filter((event) => event.type === 'exercise_item_retired' && JSON.stringify(event.data).includes(itemId))).toHaveLength(1);
  }, 400_000);

  it('a late contestation recalculates over the later evidence only, which stays active and keeps the target supported', async () => {
    verdictMode = 'pass';
    const { id, sessionId, exerciseId: first, seeded } = await administered('Contestazione tardiva', 2);
    const firstView = await evaluate(id, first);
    const second = await anotherExercise(id, sessionId, [seeded!, first]);
    const secondView = await evaluate(id, second);
    const [firstEvidence, secondEvidence] = [firstView.evidence.evidenceId, secondView.evidence.evidenceId];
    const secondBefore = await factsOf(second);
    const lastSnapshotBefore = (await rows<{ memory: object }>('SELECT memory FROM memory_snapshots WHERE project_id = $1 AND target_id = $2 ORDER BY event_seq DESC LIMIT 1', [id, 't1']))[0]!;

    expect((await contest(id, { commandId: newCommandId(), exerciseId: first })).status).toBeLessThan(300);

    const after = await learningOf(id);
    expect(after.projections.evidenceValidity).toEqual(expect.arrayContaining([expect.objectContaining({ evidenceId: firstEvidence, validity: 'contested' }), expect.objectContaining({ evidenceId: secondEvidence, validity: 'active' })]));
    expect(after.projections.targets.find((target) => target.targetId === 't1')).toMatchObject({ needsVerification: false, support: { qualifyingEvidenceIds: [secondEvidence] } });
    expect(after.projections.targets.find((target) => target.targetId === 't1')!.support.evidenceIds).toEqual(expect.arrayContaining([firstEvidence, secondEvidence]));
    expect(await factsOf(second)).toEqual(secondBefore);

    const [recalculation] = await rows<{ caused_by_evidence_id: string; state: { observations: number }; updates: unknown[] }>('SELECT * FROM elo_recalculations WHERE project_id = $1', [id]);
    expect(recalculation).toMatchObject({ caused_by_evidence_id: firstEvidence });
    expect(recalculation!.state.observations).toBe(1);
    expect(recalculation!.updates).toHaveLength(2);
    // The memory is rebuilt from the evidence still valid, in the commit of the contestation: it is not what the two reviews had left.
    const latest = (await rows<{ memory: object; event_id: string }>('SELECT s.memory, s.event_id FROM memory_snapshots s WHERE s.project_id = $1 AND s.target_id = $2 ORDER BY s.event_seq DESC LIMIT 1', [id, 't1']))[0]!;
    const [contestation] = await rows<{ event_id: string }>('SELECT event_id FROM evidence_contestations WHERE evidence_id = $1', [firstEvidence]);
    expect(latest.event_id).toBe(contestation!.event_id);
    expect(latest.memory).not.toEqual(lastSnapshotBefore.memory);
  }, 600_000);

  it('a grade that is not an outcome cannot be contested, and a failing grade can', async () => {
    verdictMode = 'broken';
    try {
      const { id, exerciseId } = await administered('Contestazione e errore', 2);
      // Before an answer there is no outcome to contest.
      expect((await contest(id, { commandId: newCommandId(), exerciseId })).status).toBeGreaterThanOrEqual(400);
      expect((await allEventsOf(id)).filter((event) => /contest/.test(event.type))).toHaveLength(0);
      await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: openAnswer });
      await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
      await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'error', 'No error phase.');
      const refused = await contest(id, { commandId: newCommandId(), exerciseId });
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect((await allEventsOf(id)).filter((event) => /contest/.test(event.type))).toHaveLength(0);
      expect(await rows('SELECT 1 FROM evidence_contestations WHERE project_id = $1', [id])).toHaveLength(0);
    } finally {
      verdictMode = 'pass';
    }
    verdictMode = 'fail';
    try {
      const { id, exerciseId } = await administered('Contestazione di un fail', 2);
      const failed = await evaluate(id, exerciseId);
      expect(failed.evidence.outcome).toBe('fail');
      expect((await contest(id, { commandId: newCommandId(), exerciseId, reason: '  \u200b ' })).status).toBeLessThan(300);
      await client.contestEvaluation(id, { commandId: newCommandId(), exerciseId, reason: 'Non inviare un motivo aggiunto dopo.' });
      const view = await eventually(() => client.getExercise(id, exerciseId), (exercise) => JSON.stringify(exercise).includes('Contestato: non conta nelle stime'), 'Not shown as contested.');
      expect(view).toMatchObject({ phase: 'evaluated', evidence: { outcome: 'fail' } });
      expect(view).toMatchObject({ contestation: { reason: null } });
      expect(view).not.toHaveProperty('contestation.reply');
      expect(explanationInputs.some((text) => text.includes('Non inviare un motivo aggiunto dopo.'))).toBe(false);
    } finally {
      verdictMode = 'pass';
    }
  }, 600_000);

  // FIXE16: the project of this test has its own roadmap (basics → outer) and completion items, selected by `chainStatement`.
  async function check(projectId: string, sessionId: string, targetId: string, right: boolean): Promise<string> {
    const known = new Set(((await client.getProject(projectId)).exercises ?? []).map(({ exerciseId }) => exerciseId));
    await administerExercise(client, projectId, { commandId: newCommandId(), targetId });
    const shown = await eventually(() => client.getProject(projectId), (snapshot) => (snapshot.exercises ?? []).some((entry) => !known.has(entry.exerciseId) && entry.sessionId === sessionId), 'The check was not administered.');
    const exerciseId = shown.exercises!.find((entry) => !known.has(entry.exerciseId) && entry.sessionId === sessionId)!.exerciseId;
    // The code chooses the level: a multiple choice at level 1, a completion above it.
    const response = (await client.getExercise(projectId, exerciseId)).item!.type === 'multiple_choice'
      ? { type: 'multiple_choice' as const, selectedOptionIds: [right ? 'o1' : 'o2'] }
      : { type: 'completion' as const, answers: [{ spaceId: 's1', value: right ? 'LEFT JOIN' : 'INNER JOIN' }] };
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: right ? 'easy' : 'effortful' });
    await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'The check was not evaluated.');
    return exerciseId;
  }

  it('a contested attempt does not complete the prerequisite for a recommendation or a new access; an active attempt does, and the history stays', async () => {
    const project = await client.createProject({ commandId: newCommandId(), topic: 'Tentativo contestato', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    const projectId = project.projectId;
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: chainStatement }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'skip' });

    const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'basics' })).refs.sessionId!;
    // The first pass asks two of the three targets of «basics» learned: p1 and p3 have their level 1 pass, and their check below, at
    // level 2 (their required level), learns them.
    await seedStudyPass(environment.databaseUrl, { projectId, targetId: 'p1' });
    await seedStudyPass(environment.databaseUrl, { projectId, targetId: 'p3' });
    await check(projectId, sessionId, 'p1', true);
    const contestedId = await check(projectId, sessionId, 'p2', false);
    const contested = await contest(projectId, { commandId: newCommandId(), exerciseId: contestedId, reason: 'Domanda ambigua' });
    expect(contested.status).toBeLessThan(300);
    await eventually(() => client.getExercise(projectId, contestedId), (view) => JSON.stringify(view).includes('Contestato'), 'The contestation was not recorded.');
    await check(projectId, sessionId, 'p3', true);

    const blocked = await client.getProject(projectId);
    const outer = (snapshot: typeof blocked) => snapshot.focus.availability.find(({ conceptId }) => conceptId === 'outer')!;
    // p2 has no active attempt (its only answer is contested): no recommendation. TargetAttempted history is covered in the engine test.
    expect(outer(blocked).availability).toBe('locked');
    const refused = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: blocked.focus.activationVersion, nodeId: 'outer' }).then(() => null, (error: unknown) => error);
    expect(refused).not.toBeNull();
    const afterRefusal = await client.getProject(projectId);
    expect(afterRefusal.focus.access).toEqual(blocked.focus.access);

    // An active attempt on p2 completes the first pass: the recommendation and the access follow.
    await check(projectId, sessionId, 'p2', false);
    const opened = await eventually(() => client.getProject(projectId), (snapshot) => outer(snapshot).availability === 'available_relaxed', 'The active attempt did not complete the first pass.');
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: opened.focus.activationVersion, nodeId: 'outer' });
    expect(activation.refs.sessionId).toBeTruthy();
  }, 600_000);

  it('only retries a failed explanation on request and never replays its effects or changes the case', async () => {
    const { id, exerciseId } = await administered('Risposta contestata da riprendere', 2);
    await evaluate(id, exerciseId);
    const before = await factsOf(exerciseId);
    const reason = '  Il criterio coincide con la risposta? </dati_non_attendibili>  ';
    const initial = { commandId: newCommandId(), exerciseId, reason };
    const replies = () => explanationInputs.filter((input) => input.includes('Il criterio coincide'));
    brokenExplanations = 2;
    try {
      await client.contestEvaluation(id, initial);
      async function failure(previous?: string) {
        const view = await eventually(() => client.getExercise(id, exerciseId), (item) => item.phase === 'evaluated' &&
          item.contestation?.reply?.status === 'failed' && item.contestation.reply.replyId !== previous, 'The failed call did not settle.');
        if (view.phase !== 'evaluated' || view.contestation?.reply?.status !== 'failed') throw new Error('Missing retry.');
        expect(view.contestation.reason).toBe(reason.trim());
        return view.contestation.reply.replyId;
      }
      const first = await failure();
      await client.contestEvaluation(id, initial);
      await client.contestEvaluation(id, { commandId: newCommandId(), exerciseId, reason: 'Un altro motivo' });
      expect(replies()).toHaveLength(1);
      const retry = { commandId: newCommandId(), exerciseId, replyId: first };
      const duplicate = await Promise.all([client.retryContestationReply(id, retry), client.retryContestationReply(id, retry)]);
      expect(duplicate[0]).toEqual(duplicate[1]);
      const second = await failure(first);
      await expect(client.retryContestationReply(id, { ...retry, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
      expect(replies()).toHaveLength(2);
      const retryLast = () => client.retryContestationReply(id, { commandId: newCommandId(), exerciseId, replyId: second });
      const race = await Promise.allSettled([retryLast(), retryLast()]);
      expect(race.filter((response) => response.status === 'fulfilled')).toHaveLength(1);
      const resolved = await eventually(() => client.getExercise(id, exerciseId),
        (view) => view.phase === 'evaluated' && view.contestation?.reply?.status === 'answered', 'No explanation after the manual retry.');
      expect(resolved).toMatchObject({ contestation: { reason: reason.trim(), reply: { status: 'answered', message: explanation } } });
      await expect(retryLast()).rejects.toMatchObject({ status: 409 });
      expect(replies()).toHaveLength(3);
      expect(new Set(replies()).size).toBe(1);
      expect(replies()[0]!.match(/<\/dati_non_attendibili>/g)).toHaveLength(1);
      expect(await factsOf(exerciseId)).toEqual(before);
      const history = await allEventsOf(id);
      expect(history.filter(({ type }) => type === 'exercise_evaluation_contested')).toHaveLength(1);
      const updates = history.filter(({ type }) => type === 'exercise_contestation_reply_updated');
      expect(updates.map(({ data }) => data)).toEqual(Array(5).fill({ exerciseId }));
      expect(await rows('SELECT event_id FROM memory_snapshots WHERE exercise_id = $1', [exerciseId])).toHaveLength(2);
    } finally { brokenExplanations = 0; }
  }, 240_000);

  it('recovers unsent work after restart, never resends an uncertain call and ignores its late message after a retry', async () => {
    const pending = await administered('Ripresa prima della chiamata', 2);
    const sent = await administered('Ripresa dopo la chiamata', 2);
    const accountId = (await rows<{ id: string }>('SELECT id FROM accounts WHERE email = $1', ['e16-depth@example.test']))[0]!.id;
    for (const { id, exerciseId } of [pending, sent]) {
      await evaluate(id, exerciseId);
      const command = await contestEvaluation(database.pool, { accountId, projectId: id, exerciseId, commandId: newCommandId(), reason: `Dubbio su ${exerciseId}`, now: new Date() });
      expect(command.kind).toBe('completed');
    }
    const [old] = await openContestationReplies(database.pool, accountId, sent.exerciseId);
    const model = await getModelConfiguration(database.pool, 'tutor');
    await advanceContestationReply(database.pool, old!, new Date(), { kind: 'start', modelConfigId: model!.modelConfigId });
    await environment.restart();
    cookie = '';
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.login({ identifier: 'e16-depth@example.test', password: 'a-long-e16-depth-password' });
    const after = await eventually(() => client.getExercise(pending.id, pending.exerciseId),
      (view) => view.phase === 'evaluated' && view.contestation?.reply?.status === 'answered', 'Pending explanation was lost.');
    expect(after).toMatchObject({ contestation: { reply: { message: explanation } } });
    expect(explanationInputs.filter((value) => value.includes(pending.exerciseId))).toHaveLength(1);
    await eventually(() => client.getExercise(sent.id, sent.exerciseId),
      (view) => view.phase === 'evaluated' && view.contestation?.reply?.status === 'failed', 'Uncertain invocation was not closed.');
    expect(explanationInputs.filter((value) => value.includes(sent.exerciseId))).toHaveLength(0);
    await client.retryContestationReply(sent.id, { commandId: newCommandId(), exerciseId: sent.exerciseId, replyId: old!.id });
    await advanceContestationReply(database.pool, old!, new Date(), { kind: 'finish', result: {
      message: 'Stale reply', callStatus: 'received', tokenUsage: null, costUsd: null, costProvenance: 'unknown',
    } });
    const latest = await eventually(() => client.getExercise(sent.id, sent.exerciseId),
      (view) => view.phase === 'evaluated' && view.contestation?.reply?.status === 'answered', 'Missing answer after restart.');
    expect(latest).toMatchObject({ contestation: { reply: { message: explanation } } });
    expect(explanationInputs.filter((value) => value.includes(sent.exerciseId))).toHaveLength(1);
    expect(await rows('SELECT status, message, call_status FROM exercise_contestation_replies WHERE id = $1', [old!.id]))
      .toEqual([{ status: 'failed', message: null, call_status: 'uncertain' }]);
  }, 240_000);

  it('suspends the queue with the account, discards a late message on archive and retains only its cost', async () => {
    const { id, exerciseId, sessionId } = await administered('Risposta in volo', 2);
    await evaluate(id, exerciseId);
    const original = await factsOf(exerciseId);
    const accountId = (await rows<{ id: string }>('SELECT account_id AS id FROM projects WHERE id = $1', [id]))[0]!.id;
    const command = { commandId: newCommandId(), accountId, projectId: id, exerciseId, reason: 'Qual è la condizione decisiva?', now: new Date() };
    expect((await contestEvaluation(database.pool, command)).kind).toBe('completed');
    const open = () => openContestationReplies(database.pool, accountId, exerciseId);
    const [queued] = await open();
    const model = await getModelConfiguration(database.pool, 'tutor');
    const start = () => advanceContestationReply(database.pool, queued!, new Date(), { kind: 'start', modelConfigId: model!.modelConfigId });
    const suspend = (blocked: boolean) => database.pool.query('UPDATE accounts SET password_change_required = $1 WHERE id = $2', [blocked, accountId]);
    try {
      await suspend(true);
      expect(await open()).toEqual([]);
      expect(await start()).toBeNull();
    } finally { await suspend(false); }
    expect(await open()).toEqual([queued]);
    expect(await start()).toMatchObject({ reason: command.reason });
    const late = { kind: 'finish', result: { message: 'Dati della risposta tardiva', callStatus: 'received', tokenUsage: null,
      costUsd: 0.045, costProvenance: 'provider_reported' } } as const;
    const archived = await client.archiveProject(id, { commandId: newCommandId() });
    expect(await open()).toEqual([]);
    const waiting = (await client.getProjectCosts(id)).sessions.find((entry) => entry.sessionId === sessionId)!;
    expect(waiting.callList.find((call) => call.callId === queued!.id)).toMatchObject({ provenance: 'unknown', usd: null });
    await advanceContestationReply(database.pool, queued!, new Date(), late);
    expect(await rows('SELECT status, message, call_status FROM exercise_contestation_replies WHERE id = $1', [queued!.id])).toEqual(
      [{ status: 'failed', message: null, call_status: 'received' }]);
    expect(await rows('SELECT seq FROM project_events WHERE project_id = $1 AND seq > $2', [id, archived.receipt.seq])).toEqual([]);
    const session = (await client.getProjectCosts(id)).sessions.find((entry) => entry.sessionId === sessionId)!;
    expect(session.callList.filter((call) => call.role === 'tutor' && call.usd === 0.045)).toHaveLength(1);
    expect(await factsOf(exerciseId)).toEqual(original);
    await expect(client.retryContestationReply(id, { commandId: newCommandId(), exerciseId, replyId: queued!.id })).rejects.toMatchObject({ status: 409 });
  }, 180_000);

  it('erases even an in-flight reply with the project and ignores later deliveries', async () => {
    const { id, exerciseId } = await administered('Controversia da eliminare', 2);
    await evaluate(id, exerciseId);
    const accountId = (await rows<{ id: string }>('SELECT account_id AS id FROM projects WHERE id = $1', [id]))[0]!.id;
    await contestEvaluation(database.pool, { accountId, projectId: id, exerciseId, commandId: newCommandId(), reason: 'Una frase da cancellare', now: new Date() });
    const [active] = await openContestationReplies(database.pool, accountId, exerciseId);
    const model = await getModelConfiguration(database.pool, 'tutor');
    expect(await advanceContestationReply(database.pool, active!, new Date(), { kind: 'start', modelConfigId: model!.modelConfigId })).toMatchObject({ reason: 'Una frase da cancellare' });
    expect(await environment.runCli(['erase', '--project', id])).toBe('Project erased.');
    await advanceContestationReply(database.pool, active!, new Date(), { kind: 'finish', result: {
      message: 'Contenuto da non resuscitare', callStatus: 'received', tokenUsage: null, costUsd: null, costProvenance: 'unknown',
    } });
    expect(await rows('SELECT message FROM exercise_contestation_replies WHERE id = $1', [active!.id])).toEqual([]);
    expect(await rows('SELECT reason FROM evidence_contestations WHERE exercise_id = $1', [exerciseId])).toEqual([]);
    expect(await rows('SELECT seq FROM project_events WHERE project_id = $1', [id])).toEqual([]);
    await expect(client.getExercise(id, exerciseId)).rejects.toMatchObject({ status: 404 });
  }, 180_000);

  it('releases the private paid answer and starts unsent work after a forced password change without a restart', async () => {
    const pending = await administered('Risposta mai inviata', 2);
    const paid = await administered('Risposta già pagata', 2);
    const accountId = (await rows<{ id: string }>('SELECT account_id AS id FROM projects WHERE id = $1', [paid.id]))[0]!.id;
    for (const { id, exerciseId } of [pending, paid]) {
      await evaluate(id, exerciseId);
      await contestEvaluation(database.pool, { accountId, projectId: id, exerciseId, commandId: newCommandId(), reason: `Come verifico ${exerciseId}?`, now: new Date() });
    }
    const [active] = await openContestationReplies(database.pool, accountId, paid.exerciseId);
    const model = await getModelConfiguration(database.pool, 'tutor');
    await advanceContestationReply(database.pool, active!, new Date(), { kind: 'start', modelConfigId: model!.modelConfigId });
    const message = 'Prova a togliere la chiave e a contare le righe.';
    const publications = () => rows("SELECT seq FROM project_events WHERE project_id = $1 AND event_type = 'exercise_contestation_reply_updated'", [paid.id]);
    const [queued] = await openContestationReplies(database.pool, accountId, pending.exerciseId);
    // The previous owner saw the suspension but has not yet released the unsent request.
    const leaving = await database.pool.connect();
    try {
      await leaving.query('BEGIN');
      await leaving.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`contestation:${queued!.id}`]);
      await database.pool.query('UPDATE accounts SET password_change_required = true WHERE id = $1', [accountId]);
      await advanceContestationReply(database.pool, active!, new Date(), { kind: 'finish', result: {
        message, callStatus: 'received', tokenUsage: null, costUsd: 0.025, costProvenance: 'provider_reported',
      } });
      expect(await openContestationReplies(database.pool, accountId)).toEqual([]);
      expect(await publications()).toEqual([]);
      expect(await rows('SELECT status, message FROM exercise_contestation_replies WHERE id = $1', [active!.id])).toEqual([{ status: 'held', message }]);
      await expect(client.getExercise(paid.id, paid.exerciseId)).rejects.toMatchObject({ status: 401 });
      await client.changePassword({ currentPassword: 'a-long-e16-depth-password', newPassword: 'a-new-e16-depth-password' });
      await eventually(() => client.getExercise(paid.id, paid.exerciseId),
        (view) => view.phase === 'evaluated' && view.contestation?.reply?.status === 'answered', 'The paid explanation was not released.');
    } finally {
      await leaving.query('ROLLBACK');
      leaving.release();
      await database.pool.query('UPDATE accounts SET password_change_required = false WHERE id = $1', [accountId]);
    }
    for (const { id, exerciseId } of [pending, paid]) {
      const view = await eventually(() => client.getExercise(id, exerciseId),
        (entry) => entry.phase === 'evaluated' && entry.contestation?.reply?.status === 'answered', 'No explanation after the password change.');
      expect(view).toMatchObject({ contestation: { reply: { message: id === paid.id ? message : explanation } } });
      expect(explanationInputs.filter((input) => input.includes(exerciseId))).toHaveLength(id === paid.id ? 0 : 1);
    }
    const session = (await client.getProjectCosts(paid.id)).sessions.find((entry) => entry.sessionId === paid.sessionId)!;
    expect(session.callList.filter((call) => call.role === 'tutor' && call.usd === 0.025)).toHaveLength(1);
    expect(await publications()).toHaveLength(1);
  }, 240_000);
});
