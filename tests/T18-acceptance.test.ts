// Solo API pubblica (SDK, comandi HTTP, snapshot e cronologia eventi); il provider locale controlla le tool call del modello.
//
// `next_node` and `next_step_proposed` are asserted through the public contract.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NextNodeRequest, NextStep, ProjectSnapshot, ReviewPlanView } from '../packages/contract/src/index';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };

const ROADMAP_MODEL = 't18-roadmap-model';
const TUTOR_MODEL = 't18-tutor-model';
const EXERCISE_MODEL = 't18-exercise-model';
const SOLVER_MODEL = 't18-solver-model';
let now = new Date('2026-02-02T08:00:00.000Z');
let followingNodeLocked = false;
const performanceId = crypto.randomUUID();
/**
 * The Tutor's script, its gates and the requests it received, per project: each project carries a tag in its goal, which every Tutor
 * request repeats in its context, so a late turn of another project consumes and counts nothing here.
 */
type Lane = { script: ScriptedCall[]; gates: Promise<void>[]; requests: string[] };
const lanes = new Map<string, Lane>();
const laneByProject = new Map<string, Lane>();
const laneOf = (projectId: string): Lane => laneByProject.get(projectId)!;
let environment: TestEnvironment;
let server: Server | undefined;
let client: MentatClient;
let cookie = '';

const roadmap = {
  version: '1',
  concepts: [
    { id: 'node-a', title: 'Join di base', estimatedMinutes: 20, prerequisiteIds: [] },
    { id: 'node-b', title: 'Join avanzate', estimatedMinutes: 25, prerequisiteIds: [] },
  ],
  targets: [
    { id: 'target-a', conceptId: 'node-a', revision: '1', statement: 'Spiegare una join di base', requiredLevel: 2 },
    { id: 'target-b', conceptId: 'node-b', revision: '1', statement: 'Spiegare una join avanzata', requiredLevel: 2 },
  ],
  performances: [{ id: performanceId, description: 'Scrivere query SQL', conceptIds: ['node-a', 'node-b'] }],
};

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', async () => {
    const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
    let call: ScriptedCall | undefined;
    if (input.model === ROADMAP_MODEL) {
      const concepts = followingNodeLocked ? roadmap.concepts.map((node) => node.id === 'node-b' ? { ...node, prerequisiteIds: ['node-a'] } : node) : roadmap.concepts;
      call = { name: 'propose_roadmap', args: { ...roadmap, concepts } };
    } else if (input.model === TUTOR_MODEL) {
      const lane = [...lanes].find(([tag]) => body.includes(tag))?.[1];
      lane?.requests.push(body);
      call = lane?.script.shift();
      await lane?.gates.shift();
    } else if (input.model === SOLVER_MODEL) {
      call = { name: 'submit_solver_feedback', args: { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false } };
    } else if (input.model === EXERCISE_MODEL) {
      const name = input.tools[0]!.function.name;
      const content = input.messages.findLast((message) => message.role === 'user')!.content;
      const draft = JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as {
        itemId: string; targetId: string; targetRevision: string; level: number; difficultyBand: string; draft: object;
      };
      const item = {
        itemId: draft.itemId, knowledgeTarget: draft.targetId, targetRevision: draft.targetRevision,
        level: draft.level, difficultyBand: draft.difficultyBand ?? 'intermediate', estimatedDurationSeconds: 90, version: 1, status: 'draft',
        ...(draft.level === 2 ? {
          memoryMeasurement: 'recall', type: 'completion', ordered: true, prompt: 'Completa: SELECT * FROM A ___ B ON A.id = B.id per conservare tutte le righe di A.',
          spaces: [{ id: 'left', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
        } : {
          memoryMeasurement: 'none', type: 'multiple_choice', prompt: 'Quale join conserva tutte le righe a sinistra?',
          options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }],
        }),
      };
      call = { name, args: name === 'submit_exercise_draft' ? { item } :
        { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: draft.draft } };
    }

    if (!call) {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: `Unexpected model or empty tutor script: ${input.model}` } }));
      return;
    }

    const toolCall = {
      index: 0,
      id: 'call-1',
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    };
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({
        id: 'controlled',
        object: 'chat.completion.chunk',
        created: 1,
        model: input.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;

    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [toolCall] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

async function requestNextNode(projectId: string, command: NextNodeRequest): Promise<Response> {
  return authenticatedFetch(`${environment.baseUrl}/api/projects/${encodeURIComponent(projectId)}/commands/next_node`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(command),
  });
}

describe('T18 acceptance: il codice decide il passo successivo e «Prossimo nodo» non altera la padronanza', () => {
  beforeAll(async () => {
    server = provider;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Il provider controllato non è in ascolto.');

    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => now } });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({
      code: await createBootstrapCode(environment),
      email: 't18@example.test',
      password: 'a-long-t18-password',
      birthYear: 1990,
    });
    await environment.runCli(
      ['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'],
      `http://127.0.0.1:${address.port}/v1\n`,
    );
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as {
      credentialId: string;
      kind: string;
    }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')?.credentialId;
    if (!endpointCredentialId) throw new Error('Credenziale endpoint del provider assente.');

    for (const [role, model] of [
      ['roadmap_generator', ROADMAP_MODEL],
      ['tutor', TUTOR_MODEL],
      ['exercise_generator', EXERCISE_MODEL],
      ['solver', SOLVER_MODEL],
    ] as const) {
      await client.configureModel({
        role,
        provider: 'openai-compatible',
        api: 'openai-completions',
        accessMode: 'local',
        model,
        endpointCredentialId,
        apiKeyCredentialId: null,
        parameters: {},
      });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server?.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  }, 60_000);

  async function study(topic: string): Promise<{ projectId: string; sessionId: string }> {
    const tag = `[t18-project-${lanes.size + 1}]`;
    const lane: Lane = { script: [], gates: [], requests: [] };
    lanes.set(tag, lane);
    const created = await client.createProject({
      commandId: newCommandId(),
      topic,
      goal: { expectedKnowledge: `Join SQL ${tag}`, expectedCapabilities: 'Scrivere query SQL' },
    });
    const projectId = created.projectId;
    laneByProject.set(projectId, lane);
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
    await client.confirmPerformances(projectId, {
      commandId: newCommandId(),
      expectedVersion: 0,
      performances: [{ id: performanceId, statement: 'Scrivere query SQL' }],
    });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    const proposed = await client.getProject(projectId);
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a', newChat: true });
    return { projectId, sessionId: activation.refs.sessionId! };
  }

  it('registra «Prossimo nodo» una volta, rifiuta una versione obsoleta e lascia attiva la sessione senza progresso', async () => {
    const { projectId, sessionId } = await study('Comando Prossimo nodo');
    const before: ProjectSnapshot = await client.getProject(projectId);
    expect(before.focus.activationVersion).toBeGreaterThan(0);
    expect(before.focus.availability.every(({ learnedTargetCount }) => learnedTargetCount === 0)).toBe(true);

    const command: NextNodeRequest = {
      commandId: newCommandId(),
      expectedActivationVersion: before.focus.activationVersion,
    };
    const firstResponse = await requestNextNode(projectId, command);
    expect(firstResponse.status).toBe(200);
    const receipt = await firstResponse.json() as {
      status: string;
      commandId: string;
      projectId: string;
      seq: number;
    };
    expect(receipt).toMatchObject({ status: 'completed', commandId: command.commandId, projectId });

    const replayResponse = await requestNextNode(projectId, command);
    expect(replayResponse.status).toBe(firstResponse.status);
    expect(await replayResponse.json()).toEqual(receipt);

    const staleCommand: NextNodeRequest = {
      commandId: newCommandId(),
      expectedActivationVersion: before.focus.activationVersion - 1,
    };
    const staleResponse = await requestNextNode(projectId, staleCommand);
    expect(staleResponse.status).toBe(409);
    const staleError = await staleResponse.json();

    const staleReplay = await requestNextNode(projectId, staleCommand);
    expect(staleReplay.status).toBe(409);
    expect(await staleReplay.json()).toEqual(staleError);

    const after: ProjectSnapshot = await client.getProject(projectId);
    expect(after.focus.activationVersion).toBe(before.focus.activationVersion);
    expect(after.focus.activeSessionId).toBe(sessionId);
    expect(after.focus.sessions.find(({ sessionId: id }) => id === sessionId)).toMatchObject({
      sessionId,
      nodeId: 'node-a',
      status: 'active',
    });
    expect(after.focus.availability).toEqual(before.focus.availability);
    expect(after.learning ?? null).toEqual(before.learning ?? null);

    const events = (await client.getProjectEventHistory(projectId, undefined, 100)).events;
    const nextNodeEvents = events.filter((event) => event.type === 'next_node_requested');
    expect(nextNodeEvents).toHaveLength(1);
    expect(nextNodeEvents[0]).toMatchObject({ causedBy: command.commandId });
    expect(events.some((event) => event.causedBy === staleCommand.commandId)).toBe(false);
  }, 180_000);

  it('lascia aperta una domanda senza risposta quando il learner apre la scelta del nodo', async () => {
    const { projectId, sessionId } = await study('Domanda ancora aperta');
    const { script, requests } = laneOf(projectId);
    script.push({ name: 'ask', args: { conceptId: 'node-a', intent: 'Capire', presentation: { message: 'Che cosa conserva la join?' }, response: { kind: 'free_text' } } });
    await client.startTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.at(-1)?.action, { timeout: 60_000 }).toBe('ask');
    const before = await client.getProject(projectId);
    const ask = before.conversation!.entries.at(-1)!;
    expect(ask.open).toBeUndefined();
    const calls = requests.length;
    await client.nextNode(projectId, { commandId: newCommandId(), expectedActivationVersion: 1 });
    const after = await client.getProject(projectId);
    expect(after.focus.activeSessionId).toBe(sessionId);
    expect(after.conversation!.entries).toEqual([{ ...ask, open: true }]);
    expect(requests).toHaveLength(calls);
  }, 180_000);

  it('rifiuta un `learner_request` inventato e, senza review in scadenza, propone il nodo raccomandato dal codice', async () => {
    const { projectId, sessionId } = await study('Fine attività');
    const planResponse = await authenticatedFetch(`${environment.baseUrl}/api/review-plan`);
    expect(planResponse.status).toBe(200);
    const plan = await planResponse.json() as { projects: { projectId: string; items: unknown[] }[] };
    expect(plan.projects.flatMap(({ items }) => items)).toHaveLength(0);

    const before: ProjectSnapshot = await client.getProject(projectId);
    const { script, requests } = laneOf(projectId);
    script.push(
      { name: 'next', args: { reason: 'learner_request' } },
      { name: 'next', args: { reason: 'objective_met' } },
    );
    await client.sendTutorMessage(projectId, {
      commandId: newCommandId(),
      sessionId,
      expectedActivationVersion: before.focus.activationVersion,
      text: 'Puoi spiegarmi meglio come funziona una join?',
    });

    await expect.poll(() => requests.length, { timeout: 60_000 }).toBe(2);
    expect(requests[1]).toMatch(/non ha chiesto|next_without_request/i);
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
    await expect.poll(async () => {
      const history = await client.getProjectEventHistory(projectId, undefined, 100);
      return history.events.filter((event) => event.type === 'next_step_proposed').length;
    }, { timeout: 60_000 }).toBe(1);

    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    const proposals = history.events.filter((event) => event.type === 'next_step_proposed');
    expect(proposals).toHaveLength(1);
    const proposal = proposals[0]!;
    expect(proposal.data).toMatchObject({
      reason: 'objective_met',
      proposal: {
        kind: 'recommended_nodes',
        nodes: [{ conceptId: 'node-b', access: 'recommendation' }],
      },
    });
    if (proposal.data.proposal.kind !== 'recommended_nodes') throw new Error('Nodi raccomandati assenti dalla proposta.');
    expect(proposal.data.proposal.nodes.map(({ conceptId }) => conceptId)).toEqual(['node-b']);

    const after: ProjectSnapshot = await client.getProject(projectId);
    expect(after.focus.activeSessionId).toBe(sessionId);
    expect(after.focus.availability).toEqual(before.focus.availability);
    expect(after.learning ?? null).toEqual(before.learning ?? null);
    const published = JSON.stringify(after) + JSON.stringify(history.events);
    expect(published).not.toContain('"reason":"learner_request"');
    expect(published).not.toContain('next_without_request');
    expect(after.conversation?.nextStep).toEqual(proposal.data);
    expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session erased.');
    expect((await client.getProject(projectId)).conversation?.nextStep).toBeUndefined();
    expect((await client.getProjectEventHistory(projectId, undefined, 100)).events.some((event) => event.type === 'next_step_proposed')).toBe(false);
  }, 180_000);

  async function say(projectId: string, sessionId: string, text: string, action?: ScriptedCall) {
    const before = await client.getProject(projectId);
    if (action) laneOf(projectId).script.push(action);
    const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: before.focus.activationVersion, text });
    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return snapshot.asOfSeq > receipt.seq && snapshot.conversation?.turnId === receipt.refs.turnId && snapshot.conversation?.status === 'idle'
        ? snapshot.conversation.nextStep : undefined;
    }, { timeout: 60_000 }).toBeDefined();
    return (await client.getProject(projectId)).conversation!.nextStep!;
  }

  it('mantiene il passo confermato mentre il messaggio già in coda riceve risposta', async () => {
    const { projectId, sessionId } = await study('Due turni in coda con proposta');
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const { script, gates, requests } = laneOf(projectId);
    gates.push(first.promise, second.promise);
    script.push(
      { name: 'next', args: { reason: 'objective_met' } },
      { name: 'explain', args: { conceptId: 'node-a', intent: 'Riepilogare', presentation: { message: 'Le join collegano le tabelle.' } } },
    );
    const send = (text: string) => client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
    try {
      await send('Il passaggio è chiaro.');
      await expect.poll(() => requests.length).toBe(1);
      const queued = await send('Aggiungi un dettaglio, per favore.');
      first.resolve();
      await expect.poll(() => requests.length).toBe(2);
      const snapshot = (await client.getProject(projectId)).conversation;
      expect(snapshot).toMatchObject({ status: 'responding', nextStep: { reason: 'objective_met' } });
      expect(snapshot?.entries.find(({ entryId }) => entryId === queued.refs.entryId)?.delivery).toBe('delivered');
      const published = (await client.getProjectEventHistory(projectId, undefined, 30)).events.findLast(({ type }) => type === 'conversation_updated');
      expect(published?.data).toMatchObject({ status: 'responding', nextStep: snapshot?.nextStep });
    } finally {
      first.resolve();
      second.resolve();
      await expect.poll(async () => (await client.getProject(projectId)).conversation?.status).toBe('idle');
    }
    expect((await client.getProject(projectId)).conversation?.nextStep).toBeUndefined();
  });

  it('propone soltanto un ripasso facoltativo se il prossimo nodo non è raccomandato; il learner può aprirlo con riserva', async () => {
    followingNodeLocked = true;
    const { projectId, sessionId } = await study('Percorso con un prerequisito');
    followingNodeLocked = false;
    const before = await client.getProject(projectId);
    expect(before.focus.availability.find((node) => node.conceptId === 'node-b')?.availability).toBe('locked');
    expect(await say(projectId, sessionId, 'Mi sono bloccato.', { name: 'next', args: { reason: 'stuck' } })).toEqual({
      reason: 'stuck', proposal: { kind: 'optional_recap' },
    });
    await client.nextNode(projectId, { commandId: newCommandId(), expectedActivationVersion: before.focus.activationVersion });
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: before.focus.activationVersion, nodeId: 'node-b', access: 'learner_request', newChat: true });
    const after = await client.getProject(projectId);
    expect(after.focus.sessions.find((session) => session.sessionId === sessionId)?.status).toBe('suspended');
    expect(after.focus.access.find((grant) => grant.conceptId === 'node-b')).toMatchObject({ mode: 'relaxed', reasons: [{ prerequisiteId: 'node-a', reason: 'learner_request' }] });
    expect(after.focus.availability.every(({ learnedTargetCount }) => learnedTargetCount === 0)).toBe(true);
  }, 180_000);

  it('rispetta la finestra dell’esercizio aperto e registra “Non lo so” solo al cambio effettivo', async () => {
    const { projectId, sessionId } = await study('Prova da lasciare');
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.some((p) => p.targetId === 'target-a' && p.level === 1 && p.status === 'admitted'), { timeout: 60_000 }).toBe(true);
    await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'target-a' });
    let exerciseId = '';
    await expect.poll(async () => {
      exerciseId = (await client.getProject(projectId)).exercises?.find((exercise) => exercise.sessionId === sessionId && exercise.phase === 'awaiting_answer')?.exerciseId ?? '';
      return exerciseId;
    }, { timeout: 60_000 }).not.toBe('');
    const command = { commandId: newCommandId(), expectedActivationVersion: 1 };
    const blocked = await requestNextNode(projectId, command);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ conflictType: 'exercise_answer_required', factId: exerciseId });
    await client.nextNode(projectId, { ...command, commandId: newCommandId(), dontKnowExerciseId: exerciseId });
    expect((await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
    expect((await client.getProject(projectId)).focus.activeSessionId).toBe(sessionId);
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-b', dontKnowExerciseId: exerciseId, newChat: true });
    expect(await client.getExercise(projectId, exerciseId)).toMatchObject({ answer: { kind: 'dont_know' } });
    expect((await client.getProject(projectId)).focus.sessions.find((session) => session.status === 'active')?.nodeId).toBe('node-b');
  }, 180_000);

  it('propone la review nel budget globale, ma non se il learner chiede di proseguire o se la scadenza non entra nel budget', async () => {
    const source = await study('Progetto con richiamo FSRS');
    const current = await study('Progetto con studio corrente');
    await expect.poll(async () => (await client.getProject(source.projectId)).exercisePreparations?.some((p) => p.targetId === 'target-a' && p.level === 2 && p.status === 'admitted'), { timeout: 60_000 }).toBe(true);
    // A level-1 pass already recorded: the code asks the study exercise at level 2, the recall FSRS schedules.
    await seedStudyPass(environment.databaseUrl, { projectId: source.projectId, targetId: 'target-a', at: now });
    await client.administerExercise(source.projectId, { commandId: newCommandId(), targetId: 'target-a' });
    let exerciseId = '';
    await expect.poll(async () => {
      exerciseId = (await client.getProject(source.projectId)).exercises?.find((exercise) => exercise.phase === 'awaiting_answer')?.exerciseId ?? '';
      return exerciseId;
    }, { timeout: 60_000 }).not.toBe('');
    await client.submitExerciseAnswer(source.projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 'left', value: 'LEFT JOIN' }] } } });
    await client.closeExerciseDifficulty(source.projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(source.projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    now = new Date(now.getTime() + 90 * 86_400_000);
    await environment.restart();
    cookie = '';
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.login({ identifier: 't18@example.test', password: 'a-long-t18-password' });
    const beforeSource = await client.getProject(source.projectId);
    const beforeCurrent = await client.getProject(current.projectId);
    const { pool } = createDatabase(environment.databaseUrl);
    const gate = await pool.connect();
    let reading: Promise<ReviewPlanView> | undefined;
    let proposing: Promise<NextStep | undefined> | undefined;
    try {
      await pool.query(`CREATE FUNCTION hold_review_insert() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(181802); RETURN NEW; END $$;
        CREATE TRIGGER hold_review_insert BEFORE INSERT ON reviews FOR EACH ROW EXECUTE FUNCTION hold_review_insert()`);
      await gate.query('BEGIN');
      await gate.query('SELECT pg_advisory_xact_lock(181802)');
      const waitForAdvisory = async (pattern: string) => {
        await expect.poll(async () => (await pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory' AND query LIKE $1",
          [pattern],
        )).rowCount).toBeGreaterThan(0);
      };
      const planResult = client.getReviewPlan();
      reading = planResult;
      void reading.catch(() => undefined);
      await waitForAdvisory('INSERT INTO reviews%');
      // Concurrently propose `next` on the same project whose review insertion is paused.
      proposing = say(source.projectId, source.sessionId, 'Fin qui tutto chiaro.', { name: 'next', args: { reason: 'objective_met' } });
      void proposing.catch(() => undefined);
      // The proposal waits behind the paused plan: since the plan takes its projects before its lock (FINAL 6, one lock order), the wait
      // is on the project row the plan holds (`FOR SHARE`) or on the plan's lock, whichever it reaches first.
      await expect.poll(async () => (await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query NOT LIKE 'INSERT INTO reviews%'",
      )).rowCount).toBeGreaterThan(0);
    } finally {
      await gate.query('ROLLBACK');
      gate.release();
      await Promise.allSettled([reading, proposing]);
      await pool.end();
    }
    const plan = await reading!;
    expect(plan.projects).toMatchObject([{ projectId: source.projectId, status: 'proposed', items: [{ targetId: 'target-a', reason: 'due' }] }]);
    expect(await proposing!).toEqual({ reason: 'objective_met', proposal: { kind: 'review' } });
    const currentRequests = laneOf(current.projectId).requests;
    const priorCalls = currentRequests.length;
    expect(await say(current.projectId, current.sessionId, 'Passiamo al prossimo nodo?')).toEqual({
      reason: 'learner_request', proposal: { kind: 'choose_node', nodes: [{ conceptId: 'node-b', access: 'recommendation' }] },
    });
    expect(currentRequests).toHaveLength(priorCalls);
    expect(await client.getReviewPlan()).toEqual(plan);
    // The plan was already published, but changes after `next` refreshes it and before its project transaction starts.
    const raceDb = createDatabase(environment.databaseUrl);
    const projectGate = await raceDb.pool.connect();
    const providerGate = Promise.withResolvers<void>();
    laneOf(current.projectId).gates.push(providerGate.promise);
    let racing: Promise<NextStep | undefined> | undefined;
    try {
      racing = say(current.projectId, current.sessionId, 'Ho concluso questo passaggio.', { name: 'next', args: { reason: 'objective_met' } });
      void racing.catch(() => undefined);
      await expect.poll(() => currentRequests.length).toBe(priorCalls + 1);
      await projectGate.query('BEGIN');
      // `FOR KEY SHARE`: it stops the project transaction (`FOR UPDATE`) but not the plan, which takes its projects `FOR SHARE` first
      // (LEARNQA: so it waits for a grade, which holds its project `FOR NO KEY UPDATE`), both in the refresh of `next` and in the
      // duration change below.
      await projectGate.query('SELECT id FROM projects WHERE id=$1 FOR KEY SHARE', [current.projectId]);
      providerGate.resolve();
      await expect.poll(async () => (await raceDb.pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT activation_version FROM projects%FOR UPDATE'",
      )).rowCount).toBeGreaterThan(0);
      await client.setReviewDuration({ commandId: newCommandId(), minutes: 1 });
    } finally {
      providerGate.resolve();
      await projectGate.query('ROLLBACK');
      projectGate.release();
      await raceDb.pool.end();
    }
    expect(await racing).toEqual({
      reason: 'objective_met', proposal: { kind: 'recommended_nodes', nodes: [{ conceptId: 'node-b', access: 'recommendation' }] },
    });
    expect((await client.getReviewPlan()).projects).toEqual([]);
    expect(await say(current.projectId, current.sessionId, 'Abbiamo finito questo.', { name: 'next', args: { reason: 'objective_met' } })).toEqual({
      reason: 'objective_met', proposal: { kind: 'recommended_nodes', nodes: [{ conceptId: 'node-b', access: 'recommendation' }] },
    });
    const afterSource = await client.getProject(source.projectId);
    const afterCurrent = await client.getProject(current.projectId);
    expect(afterSource.memory).toEqual(beforeSource.memory);
    expect(afterSource.exercises).toEqual(beforeSource.exercises);
    expect(afterCurrent.learning).toEqual(beforeCurrent.learning);
    expect(afterCurrent.exercises).toEqual(beforeCurrent.exercises);
    expect(afterCurrent.focus.activeSessionId).toBe(current.sessionId);
  }, 180_000);
});
