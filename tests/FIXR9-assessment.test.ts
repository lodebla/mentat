// FIXR9: shared preparations and explanation-only re-explain, through the public API, with Postgres, web and worker.
// The provider is a controlled local server; every question is a real Esercizi administration of a prepared pool item.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExerciseView, ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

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
// Three independent nodes with six targets each: eighteen targets, more than the fifteen-answer limit.
const wide = {
  concepts: ['n1', 'n2', 'n3'].map((id) => ({ id, title: `Nodo ${id}`, estimatedMinutes: 30, prerequisiteIds: [] })),
  targets: ['n1', 'n2', 'n3'].flatMap((conceptId) => [1, 2, 3, 4, 5, 6].map((index) => ({
    id: `${conceptId}-t${index}`, conceptId, revision: '1', statement: `Obiettivo ${index} di ${conceptId}`, requiredLevel: 2,
  }))),
};
const single = {
  concepts: [{ id: 'a', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
  targets: [{ id: 'ta', conceptId: 'a', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
};
let roadmap: typeof chain = chain;
let openL2 = false;
let generated = 0;
let reviewerSteps: ('server_error' | 'invalid_quote')[] = [];
let tutorConcept = 'a';
// Scripted Tutor actions, one per provider call; an empty script answers with an explanation.
let tutorScript: ('exercise' | 'explain')[] = [];
let tutorCalls = 0;
// Interleavings with the pool preparations queued at unlock: hold or fail the first draft for one target and level.
let draftHook: { targetId: string; level: number; mode: 'hold' | 'fail'; seen: () => void; release: Promise<void> } | null = null;

const itemFor = (targetId: string, level: number, sequence: number) => level === 3 || openL2
  ? { itemId: `r09-${targetId}-l${level}-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: level === 3 ? 'none' : 'recall', difficultyBand: 'intermediate',
      level, type: 'open_short', prompt: `Spiega il caso ${sequence}.`, referenceAnswer: 'Conserva le righe della tabella sinistra.',
      evaluation: { criteria: [{ id: 'c1', text: 'Conserva le righe di sinistra', ...(level === 3 ? {} : { measurement: 'recall' }) }, { id: 'c2', text: 'Gestisce le righe senza corrispondenza', ...(level === 3 ? {} : { measurement: 'recall' }) }] },
      estimatedDurationSeconds: 90, version: 1, status: 'draft' }
  : { itemId: `r09-${targetId}-l2-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
      level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
      ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
      estimatedDurationSeconds: 45, version: 1, status: 'draft' };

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

describe('FIXR9: assessment flows against concurrent work', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { type: string; text?: string }[] }[] };
        if (input.model === 'tutor') tutorCalls++;
        const name = input.model === 'tutor' ? tutorScript.shift() ?? 'explain' : input.tools[0]!.function.name;
        const content = input.messages.findLast((message) => message.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; level?: number; draft?: object } : {};
        const step = name === 'submit_verdict' ? reviewerSteps.shift() : undefined;
        if (step === 'server_error') { response.writeHead(500, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: step } })); return; }
        let output: unknown;
        if (name === 'propose_roadmap') output = { version: '1', ...roadmap, performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: roadmap.concepts.map(({ id }) => id) }] };
        else if (name === 'submit_exercise_draft') {
          const hook = draftHook;
          if (hook && hook.targetId === preparation.targetId && hook.level === preparation.level) {
            if (hook.mode === 'hold') draftHook = null;
            hook.seen();
            if (hook.mode === 'hold') {
              void hook.release.then(() => respond({ item: itemFor(preparation.targetId!, preparation.level!, ++generated) }));
              return;
            }
            output = { item: { ...itemFor(preparation.targetId!, 2, ++generated), level: 2 } };
          } else output = { item: itemFor(preparation.targetId!, preparation.level!, ++generated) };
        }
        else if (name === 'exercise') output = { conceptId: tutorConcept, knowledgeTarget: 'ta', level: 2, intent: 'Verificare', presentation: { message: 'Prova questo esercizio.' } };
        else if (name === 'explain') output = { conceptId: tutorConcept, intent: 'Rispiegare il target', presentation: { message: 'Ecco di nuovo la spiegazione del target.' } };
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else if (name === 'submit_verdict') output = step === 'invalid_quote'
          ? { criteria: [{ id: 'c1', met: true, quote: 'parole assenti dalla risposta' }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] }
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixr9@example.test', password: 'a-long-r09-password', birthYear: 1990 });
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
    }, `No new ${kind} question.`, 60_000).catch(async (error: unknown) => {
      const last = await client.getProject(projectId);
      const pretest = { ...last.pretest, orientations: undefined };
      throw new Error(`${String(error).slice(0, 200)} ${JSON.stringify({ pretest, testOut: last.testOut, preparations: last.exercisePreparations, exercises: last.exercises?.map((exercise) => [exercise.targetId, exercise.phase]) })}`);
    });
    return client.getExercise(projectId, snapshot[kind]!.currentExerciseId!);
  }

  async function answer(projectId: string, exercise: ExerciseView, correct: boolean): Promise<{ phase: ExerciseView['phase']; evidence?: { evidenceId: string; outcome: string } }> {
    const response = exercise.item?.type === 'completion'
      ? { type: 'completion' as const, answers: [{ spaceId: 's1', value: correct ? 'LEFT JOIN' : 'INNER JOIN' }] }
      : { type: 'open_short' as const, text: 'Non conserva nulla.' };
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'answer', response } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'easy' });
    const view = await eventually(() => client.getExercise(projectId, exercise.exerciseId), (value) => value.phase === 'evaluated' || value.phase === 'error', 'Answer was not evaluated.');
    return view.phase === 'evaluated' ? { phase: view.phase, evidence: view.evidence } : { phase: view.phase };
  }

  function targetProgress(snapshot: ProjectSnapshot, targetId: string): string | undefined {
    const learning = snapshot.learning as { projections?: { targets?: { targetId: string; progress: string }[] } } | undefined;
    return learning?.projections?.targets?.find((target) => target.targetId === targetId)?.progress;
  }

  it('refuses a pretest question that would land on the continuation of another flow, instead of accepting it silently', async () => {
    // The node-detail «Verifica questo obiettivo» flow: an ordinary request for tb, whose preparation is held at the provider.
    const started = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    draftHook = { targetId: 'tb', level: 2, mode: 'hold', seen: started.resolve, release: released.promise };
    try {
      const projectId = await approvedProject('Preparazione di un altro flusso', chain);
      await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
      await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'tb', level: 2, testOut: true });
      await started.promise;

      // The pretest starts from tb: the shared preparation belongs to the ordinary request, so the question could never reach the run.
      await expect(client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' })).rejects.toMatchObject({ status: 409, details: { conflictType: 'exercise_preparation_in_progress' } });
      expect((await client.getProject(projectId)).pretest).toMatchObject({ status: 'offered', runId: null });

      // The preparation still serves the flow that asked for it.
      released.resolve();
      const delivered = await eventually(() => client.getProject(projectId), (snapshot) => (snapshot.exercises ?? []).some((exercise) => exercise.targetId === 'tb'), 'The ordinary request did not receive its exercise.');
      expect(delivered.exercises!.filter((exercise) => exercise.targetId === 'tb')).toHaveLength(1);
      expect(delivered.pretest?.status).toBe('offered');
    } finally { released.resolve(); draftHook = null; }
  }, 180_000);

  it('delivers the question to the restarted pretest when the previous run left its preparation running', async () => {
    const started = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    draftHook = { targetId: 'tb', level: 2, mode: 'hold', seen: started.resolve, release: released.promise };
    try {
      const projectId = await approvedProject('Pretest riavviato', chain);
      await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
      await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' });
      await started.promise;
      const first = (await client.getProject(projectId)).pretest!.runId;
      await client.stopPretest(projectId, { commandId: newCommandId() });
      await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' });
      const second = (await client.getProject(projectId)).pretest!.runId;
      expect(second).not.toBe(first);

      released.resolve();
      const snapshot = await eventually(() => client.getProject(projectId), (value) => Boolean(value.pretest?.currentExerciseId), 'The restarted pretest never received its question.', 30_000);
      expect(snapshot.pretest).toMatchObject({ status: 'running', runId: second });
      expect((await client.getExercise(projectId, snapshot.pretest!.currentExerciseId!)).targetId).toBe('tb');
    } finally { released.resolve(); draftHook = null; }
  }, 180_000);

  it('«Spiegami di nuovo questo» gets an explanation only: a valid exercise action is refused and nothing is administered', async () => {
    const projectId = await approvedProject('Rispiegazione', chain);
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
    // Two failed trials on tb at L2 in two test-outs: the third request shows the offer.
    const tried: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'b' });
      const trial = await openQuestion(projectId, 'testOut', tried);
      tried.push(trial.exerciseId);
      expect((await answer(projectId, trial, false)).evidence?.outcome).toBe('fail');
      await eventually(() => client.getProject(projectId), (snapshot) => snapshot.testOut?.status === 'concluded', 'Test-out did not conclude.');
    }
    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'b' });
    const offered = await client.getProject(projectId);
    expect(offered.testOut?.explainAgain).toMatchObject({ targetId: 'tb', targetRevision: '1', level: 2 });

    // The active session is on node a: a valid `exercise` for its target is exactly what must not happen.
    tutorConcept = 'a';
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: offered.focus.activationVersion, nodeId: 'a' });
    const exercisesBefore = (await client.getProject(projectId)).exercises!.length;
    tutorScript = ['exercise', 'explain'];
    tutorCalls = 0;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: offered.focus.activationVersion + 1,
      text: 'Spiegami di nuovo questo: Spiegare una sottoquery', explainAgain: offered.testOut!.explainAgain! });
    const explained = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.conversation?.entries.some((entry) => entry.author === 'tutor') ?? false, 'No Tutor answer.');
    expect(explained.conversation!.entries.filter((entry) => entry.author === 'tutor').map((entry) => entry.action)).toEqual(['explain']);
    expect(tutorCalls).toBe(2);
    await delay(500);
    const after = await client.getProject(projectId);
    expect(after.exercises).toHaveLength(exercisesBefore);
    expect(after.exercisePreparations?.filter((entry) => entry.targetId === 'ta' && entry.level === 2 && entry.status === 'pending') ?? []).toEqual([]);
    expect(after.testOut).toMatchObject({ status: 'running', currentExerciseId: null, explainAgain: { targetId: 'tb' } });
  }, 180_000);
});
