// R09 and FIXR9: pretest runs, orientation, conclusion and test-out through the public API, with Postgres, web and worker, and their
// interleavings with shared preparations and «Spiegami di nuovo questo».
// The provider is a controlled local server; every question is a real Esercizi administration of a prepared pool item.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExerciseView, ProjectSnapshot } from '../packages/contract/src/index';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

// a → b → c: the pretest starts from b (the most informative node), then a, then c.
const chain = {
  concepts: [
    { id: 'a', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
    { id: 'b', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: ['a'] },
    { id: 'c', title: 'Finestre', estimatedMinutes: 30, prerequisiteIds: ['b'] },
  ],
  targets: [
    { id: 'ta', conceptId: 'a', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
    { id: 'tb', conceptId: 'b', revision: '1', statement: 'Spiegare una sottoquery', requiredLevel: 2 },
    { id: 'tc', conceptId: 'c', revision: '1', statement: 'Applicare una finestra', requiredLevel: 3 },
  ],
};
// Seventeen independent nodes with two targets each: more nodes than the fifteen-question limit. The probe of each node is its L3 target.
const wideIds = Array.from({ length: 17 }, (_, index) => `n${index + 1}`);
const wide = {
  concepts: wideIds.map((id) => ({ id, title: `Nodo ${id}`, estimatedMinutes: 30, prerequisiteIds: [] })),
  targets: wideIds.flatMap((conceptId) => [2, 3].map((requiredLevel) => ({
    id: `${conceptId}-l${requiredLevel}`, conceptId, revision: '1', statement: `Obiettivo L${requiredLevel} di ${conceptId}`, requiredLevel,
  }))),
};
const single = {
  concepts: [{ id: 'a', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
  targets: [{ id: 'ta', conceptId: 'a', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
};
// joins → subqueries: the pretest starts from joins; t2 requires L3.
const pair = {
  concepts: [
    { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
    { id: 'subqueries', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
  ],
  targets: [
    { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
    { id: 't2', conceptId: 'subqueries', revision: '1', statement: 'Spiegare una sottoquery', requiredLevel: 3 },
  ],
};
let roadmap: typeof chain = chain;
let openL2 = false;
let generated = 0;
let reviewerSteps: ('server_error' | 'invalid_quote')[] = [];
// Interleavings with the pool preparations queued at unlock: hold or fail the first draft for one target and level. `short`: only a draft
// asked within a duration limit (the pretest's own probe, true) or only one without it (false).
let draftHook: { targetId: string; level: number; mode: 'hold' | 'fail'; short?: boolean; seen: () => void; release: Promise<void> } | null = null;
// The Tutor answers with an explanation on node a. A turn answering this learner message first tries a valid `exercise` (which the
// explain-again mode must refuse), then explains once the refusal comes back: selected by request content, not by arrival order.
const explainAgainRequest = 'Spiegami di nuovo questo: Applicare una finestra';
const explainAgainRefusal = 'dopo due prove non riuscite: rispondi soltanto';
let explainAgainCalls = 0;
// The open answer the reviewer accepts.
const rightAnswer = 'Tengo tutte le righe della tabella a sinistra';
// The concept every draft and decision of a probe preparation received, by tool and target.
const probeConcepts: { tool: string; targetId: string | undefined; concept: object }[] = [];

// The generator honours the requested band and duration: a pretest probe (it comes with its concept) gets a short open question, any other
// preparation a long item, so a pretest always asks a question prepared as a probe within its limit.
const itemFor = (targetId: string, level: number, sequence: number, request: { difficultyBand?: string; maxDurationSeconds?: number; concept?: object } = {}) => ({
  ...(level === 3 || openL2 || request.concept
    ? { itemId: `r09-${targetId}-l${level}-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: level === 3 ? 'none' : 'recall',
        level, type: 'open_short', prompt: `Spiega il caso ${sequence}.`, referenceAnswer: 'Conserva le righe della tabella sinistra.',
        evaluation: { criteria: [{ id: 'c1', text: 'Conserva le righe di sinistra', ...(level === 3 ? {} : { measurement: 'recall' }) }, { id: 'c2', text: 'Gestisce le righe senza corrispondenza', ...(level === 3 ? {} : { measurement: 'recall' }) }] },
        version: 1, status: 'draft' }
    : { itemId: `r09-${targetId}-l2-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall',
        level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
        ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
        version: 1, status: 'draft' }),
  difficultyBand: request.difficultyBand ?? 'intermediate', estimatedDurationSeconds: request.maxDurationSeconds ? 45 : 300,
});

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

describe('R09: pretest and test-out with real Esercizi trials', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { type: string; text?: string }[] }[] };
        let tutorAction: 'exercise' | 'explain' = 'explain';
        if (input.model === 'tutor') {
          const conversation = JSON.stringify(input.messages);
          if (conversation.includes(explainAgainRequest)) {
            explainAgainCalls++;
            if (!conversation.includes(explainAgainRefusal)) tutorAction = 'exercise';
          }
        }
        const name = input.model === 'tutor' ? tutorAction : input.tools[0]!.function.name;
        const content = input.messages.findLast((message) => message.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; level?: number; difficultyBand?: string; maxDurationSeconds?: number; concept?: object; draft?: object } : {};
        if (preparation.concept) probeConcepts.push({ tool: name, targetId: preparation.targetId ?? (preparation.draft as { knowledgeTarget?: string } | undefined)?.knowledgeTarget, concept: preparation.concept });
        // An open answer passes when the learner wrote the right answer (`rightAnswer`), with quotes taken from it.
        const right = name === 'submit_verdict' && (typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')).includes(rightAnswer);
        const step = name === 'submit_verdict' ? reviewerSteps.shift() : undefined;
        if (step === 'server_error') { response.writeHead(500, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: step } })); return; }
        let output: unknown;
        if (name === 'propose_roadmap') output = { version: '1', ...roadmap, performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: roadmap.concepts.map(({ id }) => id) }] };
        else if (name === 'submit_exercise_draft') {
          const hook = draftHook;
          if (hook && hook.targetId === preparation.targetId && hook.level === preparation.level && (hook.short === undefined || hook.short === (preparation.maxDurationSeconds !== undefined))) {
            if (hook.mode === 'hold') draftHook = null;
            hook.seen();
            if (hook.mode === 'hold') {
              void hook.release.then(() => respond({ item: itemFor(preparation.targetId!, preparation.level!, ++generated, preparation) }));
              return;
            }
            output = { item: { ...itemFor(preparation.targetId!, 2, ++generated, preparation), level: 2 } };
          } else output = { item: itemFor(preparation.targetId!, preparation.level!, ++generated, preparation) };
        }
        else if (name === 'exercise') output = { conceptId: 'a', knowledgeTarget: 'ta', intent: 'Verificare', presentation: { message: 'Prova questo esercizio.' } };
        else if (name === 'explain') output = { conceptId: 'a', intent: 'Rispiegare il target', presentation: { message: 'Ecco di nuovo la spiegazione del target.' } };
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else if (name === 'submit_verdict') output = step === 'invalid_quote'
          ? { criteria: [{ id: 'c1', met: true, quote: 'parole assenti dalla risposta' }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] }
          : right ? { criteria: [{ id: 'c1', met: true, quote: rightAnswer }, { id: 'c2', met: true, quote: rightAnswer }], misconceptions: [], flags: [] }
          : { criteria: [{ id: 'c1', met: false, quote: null }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
        respond(output);
        function respond(value: unknown) {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(value) } }] }, finish_reason: null }] })}\n\n`);
          response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
          response.end('data: [DONE]\n\n');
        }
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Provider not listening');

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'r09p@example.test', password: 'a-long-r09-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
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

  async function approvedProject(topic: string, structure: typeof chain): Promise<string> {
    roadmap = structure;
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

  /** Waits for a new open question of the running pretest (or test-out) and returns it. */
  async function openQuestion(projectId: string, kind: 'pretest' | 'testOut', previous: readonly string[] = []): Promise<ExerciseView> {
    const snapshot = await eventually(() => client.getProject(projectId), (value) => {
      const id = value[kind]?.currentExerciseId;
      return Boolean(id) && !previous.includes(id!);
    }, `No new ${kind} question.`, 90_000).catch(async (error: unknown) => {
      const last = await client.getProject(projectId);
      const pretest = { ...last.pretest, orientations: undefined };
      throw new Error(`${String(error).slice(0, 200)} ${JSON.stringify({ pretest, testOut: last.testOut, preparations: last.exercisePreparations, exercises: last.exercises?.map((exercise) => [exercise.targetId, exercise.phase]) })}`);
    });
    return client.getExercise(projectId, snapshot[kind]!.currentExerciseId!);
  }

  async function answer(projectId: string, exercise: ExerciseView, correct: boolean): Promise<{ phase: ExerciseView['phase']; evidence?: { evidenceId: string; outcome: string } }> {
    const response = exercise.item?.type === 'completion'
      ? { type: 'completion' as const, answers: [{ spaceId: 's1', value: correct ? 'LEFT JOIN' : 'INNER JOIN' }] }
      : { type: 'open_short' as const, text: correct ? `${rightAnswer}.` : 'Non conserva nulla.' };
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'answer', response } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'easy' });
    const view = await eventually(() => client.getExercise(projectId, exercise.exerciseId), (value) => value.phase === 'evaluated' || value.phase === 'error', 'Answer was not evaluated.');
    return view.phase === 'evaluated' ? { phase: view.phase, evidence: view.evidence } : { phase: view.phase };
  }

  function targetProgress(snapshot: ProjectSnapshot, targetId: string): string | undefined {
    const learning = snapshot.learning as { projections?: { targets?: { targetId: string; progress: string }[] } } | undefined;
    return learning?.projections?.targets?.find((target) => target.targetId === targetId)?.progress;
  }

  // First in the file: their draft hooks on ta at L2 must meet no preparation left running by another project.
  it('prepares its own short question instead of landing on the continuation of another flow', async () => {
    // The node-detail «Verifica questo obiettivo» flow: an ordinary request for ta, while a preparation without limit is held at the provider.
    const started = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    draftHook = { targetId: 'ta', level: 2, mode: 'hold', short: false, seen: started.resolve, release: released.promise };
    try {
      const projectId = await approvedProject('Preparazione di un altro flusso', chain);
      await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
      await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'ta', testOut: true });
      await started.promise;

      // The pretest starts from ta, the root: it never joins a preparation asked without its duration limit, so it neither waits for
      // the other flow nor takes its continuation; its question is short, while the other preparation is still held.
      await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' });
      const question = await openQuestion(projectId, 'pretest');
      expect(question).toMatchObject({ targetId: 'ta', sessionId: null, item: { level: 2 } });
      expect(question.item).toMatchObject({ type: 'open_short' });
      expect(question.item!.estimatedDurationSeconds).toBeLessThanOrEqual(45);

      // The held preparation still serves the flow that asked for it.
      released.resolve();
      const delivered = await eventually(() => client.getProject(projectId), (snapshot) => (snapshot.exercises ?? []).filter((exercise) => exercise.targetId === 'ta').length === 2, 'The ordinary request did not receive its exercise.');
      expect(delivered.pretest).toMatchObject({ status: 'running', currentExerciseId: question.exerciseId });
    } finally { released.resolve(); draftHook = null; }
  }, 180_000);

  it('delivers the question to the restarted pretest when the previous run left its preparation running', async () => {
    const started = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    draftHook = { targetId: 'ta', level: 2, mode: 'hold', short: true, seen: started.resolve, release: released.promise };
    try {
      const projectId = await approvedProject('Pretest riavviato', chain);
      await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
      await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' });
      await started.promise;
      const first = (await client.getProject(projectId)).pretest!.runId;
      await client.stopPretest(projectId, { commandId: newCommandId(), runId: first! });
      await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start', restartAfter: first! });
      const second = (await client.getProject(projectId)).pretest!.runId;
      expect(second).not.toBe(first);

      released.resolve();
      const snapshot = await eventually(() => client.getProject(projectId), (value) => Boolean(value.pretest?.currentExerciseId), 'The restarted pretest never received its question.', 90_000);
      expect(snapshot.pretest).toMatchObject({ status: 'running', runId: second });
      expect((await client.getExercise(projectId, snapshot.pretest!.currentExerciseId!)).targetId).toBe('ta');
    } finally { released.resolve(); draftHook = null; }
  }, 180_000);

  it('climbs from the foundations with short L2 questions, past passed nodes only: an L2 pass never satisfies L3, and the end proposes a node', async () => {
    const projectId = await approvedProject('Pretest completo', chain);
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' });

    // a first: the root, the foundation of the path; a short question.
    const first = await openQuestion(projectId, 'pretest');
    expect(first).toMatchObject({ targetId: 'ta', targetRevision: '1', sessionId: null, item: { level: 2 } });
    expect(first.item).toMatchObject({ type: 'open_short' });
    expect(first.item!.estimatedDurationSeconds).toBeLessThanOrEqual(45);
    // The probe was written for its whole concept: its draft and its decision both received the concept's title and targets, and only those.
    const joinConcept = { title: 'Join', targets: [{ id: 'ta', statement: 'Spiegare una join', requiredLevel: 2 }] };
    expect(probeConcepts.filter((entry) => entry.targetId === 'ta').map(({ tool, concept }) => ({ tool, concept })))
      .toEqual(expect.arrayContaining([{ tool: 'submit_exercise_draft', concept: joinConcept }, { tool: 'submit_exercise_decision', concept: joinConcept }]));
    // One question per node with targets: three at most.
    expect((await client.getProject(projectId)).pretest).toMatchObject({ status: 'running', answered: 0, limit: 3 });
    const firstEvaluated = await answer(projectId, first, true);
    expect(firstEvaluated.evidence?.outcome).toBe('pass');
    const afterPass = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.answered === 1 && snapshot.pretest.classifications.ta === 'verified_l2', 'Direct classification missing.');
    const direct = afterPass.pretest!.orientations.find((entry) => entry.conceptId === 'a' && entry.origin === 'direct')!;
    expect(direct).toMatchObject({ status: 'verified_l2', targetRevisions: [{ targetId: 'ta', revision: '1' }], supportEvidenceIds: [firstEvaluated.evidence!.evidenceId] });
    expect(afterPass.pretest!.classifications.tb).toBeUndefined();
    expect(afterPass.focus.sessions).toEqual([]);

    // a passed: b, its child, comes next.
    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'next', runId: afterPass.pretest!.runId!, afterExerciseId: first.exerciseId });
    const second = await openQuestion(projectId, 'pretest', [first.exerciseId]);
    expect(second).toMatchObject({ targetId: 'tb', item: { level: 2 } });
    expect((await answer(projectId, second, true)).evidence?.outcome).toBe('pass');
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.classifications.tb === 'verified_l2', 'b was not verified.');

    // c requires L3: the pretest still asks L2, and its pass is not enough to learn the target.
    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'next', runId: afterPass.pretest!.runId!, afterExerciseId: second.exerciseId });
    const third = await openQuestion(projectId, 'pretest', [first.exerciseId, second.exerciseId]);
    expect(third).toMatchObject({ targetId: 'tc', item: { level: 2 } });
    expect((await answer(projectId, third, true)).evidence?.outcome).toBe('pass');

    // No node left: the pretest ends by itself and proposes a node with a reason. Every node was verified but none is learned (a hint, not a
    // proof): the proposal is the first node to consolidate, a.
    // Its last question stays shown, so the learner still reads that outcome.
    const concluded = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'concluded', 'Pretest did not conclude.');
    expect(concluded.pretest).toMatchObject({ conclusionReason: 'exhausted', answered: 3, currentExerciseId: third.exerciseId, classifications: { ta: 'verified_l2', tb: 'verified_l2', tc: 'verified_l2' } });
    // A pretest pass is a hint, never a proof: not even ta, required at L2 and passed at L2, is learned.
    for (const targetId of ['ta', 'tb', 'tc']) expect(targetProgress(concluded, targetId)).not.toBe('learned');
    // Nor any other input of learning: no grant, no memory to review, no Elo update, no recall rating (the probes are recall items).
    const database = createDatabase(environment.databaseUrl, 1).pool;
    try {
      const derived = await database.query<{ grants: number; scheduled: number; elo: number; rated: number; measured: number }>(
        `SELECT (SELECT count(*) FROM learning_concessions WHERE project_id = $1)::int AS grants,
                (SELECT count(*) FROM target_memory_states WHERE project_id = $1 AND memory->>'status' = 'scheduled')::int AS scheduled,
                (SELECT count(*) FROM exercise_administrations WHERE project_id = $1 AND elo_update IS NOT NULL)::int AS elo,
                (SELECT count(*) FROM exercise_evidences WHERE project_id = $1 AND fsrs_rating IS NOT NULL)::int AS rated,
                (SELECT count(*) FROM exercise_evidences WHERE project_id = $1 AND recall_outcome <> 'not_measured')::int AS measured`, [projectId]);
      expect(derived.rows[0]).toEqual({ grants: 0, scheduled: 0, elo: 0, rated: 0, measured: 0 });
    } finally {
      await database.end();
    }
    expect(concluded.pretest!.proposal).toMatchObject({ conceptId: 'a' });
    expect(concluded.pretest!.proposal!.reason).toContain('Join');

    // Choosing another node is not a mistake: it is recorded as the effective choice, without new blocks.
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: concluded.focus.activationVersion, nodeId: 'b', access: 'learner_request' });
    const chosen = await client.getProject(projectId);
    expect(chosen.pretest).toMatchObject({ selectedConceptId: 'b', proposal: { conceptId: 'a' } });
    expect(chosen.focus.activeSessionId).not.toBeNull();

    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    const pretestEvents = history.events.filter((event) => event.type.startsWith('pretest_'));
    expect(pretestEvents.map((event) => event.type)).toEqual(['pretest_offered', 'pretest_started', 'pretest_question_requested', 'pretest_question_requested', 'pretest_concluded']);
    expect(pretestEvents.at(-1)!.data).toMatchObject({ choice: 'start', conclusionReason: 'exhausted', proposal: { conceptId: 'a' } });

    // The menu can start a new pretest later.
    await expect(client.stopPretest(projectId, { commandId: newCommandId(), runId: concluded.pretest!.runId! })).rejects.toThrow();
    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start', restartAfter: concluded.pretest!.runId! });
    const rerun = await client.getProject(projectId);
    expect(rerun.pretest?.status).toBe('running');
    expect(rerun.pretest?.runId).not.toBe(concluded.pretest!.runId);
    await client.stopPretest(projectId, { commandId: newCommandId(), runId: rerun.pretest!.runId! });
  }, 180_000);

  // QA F-03: a pretest answer never updates Elo (`feedsLearning`), so the tester view must say it was left out, not that its outcome is awaited.
  it('shows the graded pretest answers in the tester Elo as not applied because they belong to the pretest, never as awaiting their outcome', async () => {
    const projectId = await approvedProject('Pretest ed Elo', chain);
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
    const runId = (await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' })).refs.runId!;
    const first = await openQuestion(projectId, 'pretest');
    expect((await answer(projectId, first, true)).evidence?.outcome).toBe('pass');
    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'next', runId, afterExerciseId: first.exerciseId });
    const second = await openQuestion(projectId, 'pretest', [first.exerciseId]);
    expect((await answer(projectId, second, false)).evidence?.outcome).toBe('fail');

    const mixed = await approvedProject('Pretest sulle basi ed Elo', { concepts: single.concepts, targets: [
      ...single.targets, { id: 'tc', conceptId: 'a', revision: '1', statement: 'Applicare una join', requiredLevel: 3 },
    ] });
    const mixedRun = (await client.choosePretest(mixed, { commandId: newCommandId(), choice: 'start' })).refs.runId!;
    const primary = await openQuestion(mixed, 'pretest');
    expect(primary.targetId).toBe('tc');
    await answer(mixed, primary, false);
    await client.choosePretest(mixed, { commandId: newCommandId(), choice: 'next', runId: mixedRun, afterExerciseId: primary.exerciseId });
    const base = await openQuestion(mixed, 'pretest', [primary.exerciseId]);
    expect(base.targetId).toBe('ta');
    await answer(mixed, base, true);
    const self = (await client.listAccounts()).find((account) => account.email === 'r09p@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
    try {
      const view = await client.getTesterElo(projectId);
      const rows = [first, second].map(({ exerciseId }) => view.administrations.find((row) => row.exerciseId === exerciseId));
      expect(rows).toMatchObject([{ grade: 'pass', state: 'skipped', reason: 'pretest' }, { grade: 'fail', state: 'skipped', reason: 'pretest' }]);
      const basics = await client.getTesterElo(mixed);
      expect(basics.administrations.find((row) => row.exerciseId === base.exerciseId)).toMatchObject({ grade: 'pass', state: 'skipped', reason: 'pretest' });
      expect(targetProgress(await client.getProject(mixed), 'ta')).not.toBe('learned');
    } finally {
      await client.setTesterView({ active: false });
    }
  }, 180_000);

  it('a prerequisite not passed stops the climb: its descendants are never asked and the run concludes', async () => {
    const projectId = await approvedProject('Pretest bloccato', chain);
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
    const runId = (await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' })).refs.runId!;
    const first = await openQuestion(projectId, 'pretest');
    expect(first).toMatchObject({ targetId: 'ta' });
    expect((await answer(projectId, first, true)).evidence?.outcome).toBe('pass');
    // The next question is chosen once the answer is evaluated: a passed, so b comes next.
    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'next', runId, afterExerciseId: first.exerciseId });
    const second = await openQuestion(projectId, 'pretest', [first.exerciseId]);
    expect(second).toMatchObject({ targetId: 'tb' });
    expect((await answer(projectId, second, false)).evidence?.outcome).toBe('fail');

    // b failed: c is never asked, and nothing else qualifies.
    const concluded = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'concluded', 'Pretest did not conclude.');
    expect(concluded.pretest).toMatchObject({ conclusionReason: 'exhausted', answered: 2, classifications: { ta: 'verified_l2', tb: 'needs_check' } });
    expect(concluded.pretest!.classifications.tc).toBeUndefined();
    expect(concluded.exercises!.map((exercise) => exercise.targetId)).not.toContain('tc');
  }, 180_000);

  it('keeps the later study answer when the earlier pretest answer is graded last', async () => {
    const projectId = await approvedProject('Due risposte, voti in ordine inverso', single);
    await seedStudyPass(environment.databaseUrl, { projectId, targetId: 'ta', at: environment.clock.now() });
    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' });
    const probe = await openQuestion(projectId, 'pretest');
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: probe.exerciseId,
      answer: { kind: 'answer', response: { type: 'open_short', text: `${rightAnswer}.` } } });
    const study = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 'ta' });
    const trial = await client.getExercise(projectId, study);
    expect(trial.item?.level).toBe(2);
    const later = await answer(projectId, trial, false);
    expect(later.evidence?.outcome).toBe('fail');
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: probe.exerciseId, choice: 'easy' });
    const result = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'concluded', 'Pretest did not finish.');
    expect(result.exercises?.find((exercise) => exercise.exerciseId === probe.exerciseId)).toMatchObject({ evidence: { outcome: 'pass' } });
    expect(result.pretest!.classifications.ta).toBe('needs_check');
    expect(result.pretest!.orientations.find((entry) => entry.conceptId === 'a')?.supportEvidenceIds).toEqual([later.evidence!.evidenceId]);
  }, 180_000);

  it('a contested pass supports no climb: the run stops at that node as the orientation does', async () => {
    const projectId = await approvedProject('Pretest contestato', chain);
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
    const runId = (await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' })).refs.runId!;
    const first = await openQuestion(projectId, 'pretest');
    expect(first).toMatchObject({ targetId: 'ta' });
    expect((await answer(projectId, first, true)).evidence?.outcome).toBe('pass');
    await client.contestEvaluation(projectId, { commandId: newCommandId(), exerciseId: first.exerciseId, reason: 'Domanda ambigua' });

    // The contested pass no longer orients a, so it opens nothing above it: b is never asked and the run ends.
    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'next', runId, afterExerciseId: first.exerciseId });
    const concluded = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'concluded', 'Pretest did not conclude.');
    expect(concluded.pretest).toMatchObject({ conclusionReason: 'exhausted', answered: 1, classifications: { ta: 'unassessed' } });
    expect(concluded.exercises!.map((exercise) => exercise.targetId)).toEqual(['ta']);
  }, 180_000);

  it('a probe failed in an earlier pretest and passed when the pretest is done again orients the node today, keeping the earlier answer in history', async () => {
    const projectId = await approvedProject('Pretest rifatto', chain);
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
    const firstRun = (await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' })).refs.runId!;
    const firstA = await openQuestion(projectId, 'pretest');
    expect((await answer(projectId, firstA, true)).evidence?.outcome).toBe('pass');
    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'next', runId: firstRun, afterExerciseId: firstA.exerciseId });
    const firstB = await openQuestion(projectId, 'pretest', [firstA.exerciseId]);
    expect(firstB).toMatchObject({ targetId: 'tb' });
    const failed = await answer(projectId, firstB, false);
    expect(failed.evidence?.outcome).toBe('fail');
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'concluded' && snapshot.pretest.classifications.tb === 'needs_check', 'The first run did not conclude on b.');

    // Done again from the menu, the same probe of b passes.
    const runId = (await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start', restartAfter: firstRun })).refs.runId!;
    const secondA = await openQuestion(projectId, 'pretest', [firstA.exerciseId, firstB.exerciseId]);
    expect((await answer(projectId, secondA, true)).evidence?.outcome).toBe('pass');
    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'next', runId, afterExerciseId: secondA.exerciseId });
    const secondB = await openQuestion(projectId, 'pretest', [firstA.exerciseId, firstB.exerciseId, secondA.exerciseId]);
    expect(secondB).toMatchObject({ targetId: 'tb' });
    const passed = await answer(projectId, secondB, true);
    expect(passed.evidence?.outcome).toBe('pass');
    await client.stopPretest(projectId, { commandId: newCommandId(), runId });

    const redone = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'concluded' && snapshot.pretest.answered === 2, 'The second run did not stop.');
    expect(redone.pretest!.classifications).toMatchObject({ ta: 'verified_l2', tb: 'verified_l2' });
    const b = redone.pretest!.orientations.find((entry) => entry.conceptId === 'b' && entry.origin === 'direct')!;
    expect(b).toMatchObject({ status: 'verified_l2', supportEvidenceIds: [passed.evidence!.evidenceId] });
    expect(b.supersededResponses?.map(({ evidenceId }) => evidenceId)).toEqual([failed.evidence!.evidenceId]);
    // The earlier fail stays in history, and the redone pass is still a hint: nothing is learned.
    expect(redone.exercises!.find((exercise) => exercise.exerciseId === firstB.exerciseId)).toMatchObject({ phase: 'evaluated' });
    for (const targetId of ['ta', 'tb']) expect(targetProgress(redone, targetId)).not.toBe('learned');
  }, 240_000);

  it('asks real L2 pool questions, and stopping mid-way classifies only what was observed', async () => {
    const projectId = await approvedProject('Pretest interrotto', pair);
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
    const runId = (await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' })).refs.runId!;
    const exercise = await openQuestion(projectId, 'pretest');
    // A real administration of a validated L2 item, tied to the target and revision it observes.
    // The learner view hides the item's knowledgeTarget; the administration carries the real target and revision.
    expect(exercise).toMatchObject({ targetId: 't1', targetRevision: '1', sessionId: null, item: { level: 2 } });
    expect((await answer(projectId, exercise, true)).phase).toBe('evaluated');
    await client.stopPretest(projectId, { commandId: newCommandId(), runId });
    const stopped = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status !== 'running' && snapshot.pretest?.status !== 'offered', 'Pretest did not stop.');
    expect(stopped.pretest?.classifications?.t1).toBe('verified_l2');
    // t2 was never asked: no answer and no verification for it (its requiredLevel is 3, an L2 pass could not satisfy it anyway).
    expect(stopped.pretest?.classifications?.t2).not.toBe('verified_l2');
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    const administered = history.events.filter((event) => event.type === 'exercise_administered');
    expect(administered.map((event) => JSON.stringify(event.data))).not.toEqual(expect.arrayContaining([expect.stringContaining('"targetId":"t2"')]));
    // No learning session was opened by the pretest.
    expect(stopped.focus.sessions).toEqual([]);
    expect(stopped.focus.activeSessionId).toBeNull();
  }, 180_000);

  it('a technical evaluation failure leaves the target unassessed, never needs_check', async () => {
    openL2 = true;
    try {
      const projectId = await approvedProject('Pretest guasto', single);
      await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
      await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' });
      const exercise = await openQuestion(projectId, 'pretest');
      reviewerSteps = ['server_error', 'invalid_quote'];
      const failed = await answer(projectId, exercise, true);
      expect(failed.phase).toBe('error');
      expect(failed).not.toHaveProperty('evidence');
      const concluded = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'concluded', 'Pretest did not conclude.');
      expect(concluded.pretest).toMatchObject({ answered: 1, classifications: { ta: 'unassessed' } });
      expect(concluded.pretest!.orientations).toMatchObject([{ conceptId: 'a', origin: 'direct', status: 'unassessed', supportEvidenceIds: [] }]);
    } finally { openL2 = false; reviewerSteps = []; }
  }, 180_000);

  it('a test-out checks every target of the chosen node at its requiredLevel without a session, and offers «Spiegami di nuovo questo» before a third trial', async () => {
    const projectId = await approvedProject('Test-out', chain);
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');

    // An L2 target is tried at L2, without any session or pretest classification.
    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'b' });
    const l2 = await openQuestion(projectId, 'testOut');
    expect(l2).toMatchObject({ targetId: 'tb', targetRevision: '1', sessionId: null, item: { level: 2 } });
    await answer(projectId, l2, true);
    const afterB = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.testOut?.status === 'concluded', 'Test-out did not conclude.');
    expect(afterB.testOut!.targets).toEqual([{ targetId: 'tb', targetRevision: '1', requiredLevel: 2, exerciseId: l2.exerciseId, outcome: 'pass' }]);
    expect(afterB.pretest).toMatchObject({ status: 'offered', classifications: {}, orientations: [] });
    expect(afterB.focus.sessions).toEqual([]);

    // An L3 target is tried at L3: two failures in a row.
    const tried: string[] = [l2.exerciseId];
    for (let attempt = 0; attempt < 2; attempt++) {
      await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'c' });
      const trial = await openQuestion(projectId, 'testOut', tried);
      tried.push(trial.exerciseId);
      expect(trial).toMatchObject({ targetId: 'tc', sessionId: null, item: { level: 3 } });
      // Never while a trial is open.
      expect((await client.getProject(projectId)).testOut?.explainAgain).toBeNull();
      expect((await answer(projectId, trial, false)).evidence?.outcome).toBe('fail');
      await eventually(() => client.getProject(projectId), (snapshot) => snapshot.testOut?.status === 'concluded', 'Test-out did not conclude.');
    }
    const before = await client.getProject(projectId);
    expect(before.pretest).toMatchObject({ classifications: {}, orientations: [] });

    // Third request: the offer comes first, with no trial open.
    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'c' });
    const offered = await client.getProject(projectId);
    expect(offered.testOut).toMatchObject({ status: 'running', currentExerciseId: null, explainAgain: { label: 'Spiegami di nuovo questo', targetId: 'tc', targetRevision: '1', level: 3 } });

    // Choosing it reuses the existing Tutor conversation and gets an explanation only (FIXR9): the session is on node a, and a valid
    // `exercise` for its target is refused; no evidence, no trial administered, skipped or completed.
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: offered.focus.activationVersion, nodeId: 'a' });
    // The unlock pool of node a (three background L2 preparations for `ta`, `scheduleUnlockedExercisePools`) may still be pending:
    // the refused action must add no preparation of its own, so the check compares against the work known before it.
    const preparationsBefore = new Set(((await client.getProject(projectId)).exercisePreparations ?? []).map(({ workId }) => workId));
    explainAgainCalls = 0;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: offered.focus.activationVersion + 1,
      text: explainAgainRequest, explainAgain: offered.testOut!.explainAgain! });
    const explained = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.conversation?.entries.some((entry) => entry.author === 'tutor') ?? false, 'No Tutor answer.');
    expect(explained.conversation!.entries.filter((entry) => entry.author === 'tutor').map((entry) => entry.action)).toEqual(['explain']);
    // The refused `exercise`, then the explanation.
    expect(explainAgainCalls).toBe(2);
    // Nothing happens later either: the refused action had no effect to complete.
    await delay(500);
    const after = await client.getProject(projectId);
    expect(after.exercises).toHaveLength(tried.length);
    expect(after.exercises!.filter((exercise) => exercise.phase === 'evaluated')).toHaveLength(before.exercises!.filter((exercise) => exercise.phase === 'evaluated').length);
    expect(after.exercisePreparations?.filter((entry) => entry.targetId === 'ta' && entry.level === 2 && !preparationsBefore.has(entry.workId)) ?? []).toEqual([]);
    expect(after.testOut).toMatchObject({ status: 'running', currentExerciseId: null, explainAgain: { targetId: 'tc', targetRevision: '1', level: 3 } });
    expect(after.pretest).toMatchObject({ classifications: {}, orientations: [] });

    // Ignoring it, the learner answers right away: the code proposes the same trial again at L3.
    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'c', next: true });
    const third = await openQuestion(projectId, 'testOut', tried);
    expect(third).toMatchObject({ targetId: 'tc', sessionId: null, item: { level: 3 } });
    expect((await client.getProject(projectId)).testOut?.explainAgain).toBeNull();
  }, 180_000);

  for (const mode of ['hold', 'fail'] as const) {
    it(`a test-out still gets its L3 question when the pool preparation for that target is ${mode === 'hold' ? 'already running' : 'already failed'}`, async () => {
      const started = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      draftHook = { targetId: 'tc', level: 3, mode, seen: started.resolve, release: released.promise };
      try {
        const projectId = await approvedProject(`Test-out con pool ${mode}`, chain);
        // Passing tb unlocks c: E06 queues the pool preparations of tc in background.
        await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'b' });
        const passed = await openQuestion(projectId, 'testOut');
        await answer(projectId, passed, true);
        await eventually(() => client.getProject(projectId), (snapshot) => snapshot.testOut?.status === 'concluded', 'Test-out did not conclude.');
        await started.promise;
        if (mode === 'fail') {
          // Every pool preparation of tc at L3 (one per unlock ordinal) fails before the learner asks.
          await eventually(() => client.getProject(projectId), (snapshot) => {
            const l3 = snapshot.exercisePreparations?.filter((entry) => entry.targetId === 'tc' && entry.level === 3) ?? [];
            return l3.length > 0 && l3.every((entry) => entry.status === 'failed');
          }, 'The pool preparations did not fail.');
          draftHook = null;
        }
        await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'c' });
        if (mode === 'hold') released.resolve();
        const trial = await openQuestion(projectId, 'testOut', [passed.exerciseId]);
        expect(trial).toMatchObject({ targetId: 'tc', sessionId: null, item: { level: 3 } });
      } finally { released.resolve(); draftHook = null; }
    }, 180_000);
  }

  // Last in the file: its long roadmap leaves more than a hundred background preparations queued ahead of those of any later project.
  // The cap (15) has no other end-to-end test: only this run proves it. A run holds one open question at a time, so the fifteen answers
  // are sequential by design.
  it('stops at fifteen answers when the roadmap has more nodes, one question per node, without touching the nodes never asked', async () => {
    const projectId = await approvedProject('Pretest al limite', wide);
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
    expect((await client.getProject(projectId)).pretest?.limit).toBe(15);
    const runId = (await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' })).refs.runId!;
    const asked: string[] = [];
    for (let index = 0; index < 15; index++) {
      if (index > 0) await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'next', runId, afterExerciseId: asked.at(-1)! });
      const exercise = await openQuestion(projectId, 'pretest', asked);
      asked.push(exercise.exerciseId);
      await answer(projectId, exercise, true);
      expect((await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.answered === index + 1, 'Counter did not move.')).pretest?.answered).toBe(index + 1);
    }
    const concluded = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'concluded', 'Limit did not conclude.');
    expect(concluded.pretest).toMatchObject({ conclusionReason: 'limit', answered: 15 });
    const administered = concluded.exercises!.map((exercise) => exercise.targetId);
    // Each node once, on its probe (the L3 target); the sixteenth and seventeenth nodes have no answer and no classification.
    expect([...administered].sort()).toEqual(wideIds.slice(0, 15).map((id) => `${id}-l3`).sort());
    for (const targetId of ['n16-l2', 'n16-l3', 'n17-l2', 'n17-l3']) expect(concluded.pretest!.classifications[targetId]).not.toBe('verified_l2');
    // A probe is written for its whole node: n1's draft and decision both received its title and both its targets, and nothing else.
    const n1 = { title: 'Nodo n1', targets: [2, 3].map((requiredLevel) => ({ id: `n1-l${requiredLevel}`, statement: `Obiettivo L${requiredLevel} di n1`, requiredLevel })) };
    expect(probeConcepts.filter((entry) => entry.targetId === 'n1-l3').map(({ tool, concept }) => ({ tool, concept })))
      .toEqual(expect.arrayContaining([{ tool: 'submit_exercise_draft', concept: n1 }, { tool: 'submit_exercise_decision', concept: n1 }]));
    await expect(client.choosePretest(projectId, { commandId: newCommandId(), choice: 'next', runId, afterExerciseId: asked.at(-1)! })).rejects.toThrow();
  }, 300_000);
});
