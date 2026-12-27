// E06: available nodes prepare their pool without being asked.
// Public API only (commands, exercise view, project snapshot, event history) with a controlled provider. Background preparations
// appear in the same public `snapshot.exercisePreparations` list used by the explicit `prepareExercise` command of E04/E05.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
let projectId = '';
const providerCalls: string[] = [];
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

describe('E06 acceptance: available nodes prepare their pool without being asked', () => {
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
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; level?: number; difficultyBand?: string; draft?: object } : {};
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
        else if (name === 'submit_exercise_draft') {
          if (failPreparation) { response.writeHead(500); response.end('provider unavailable'); return; }
          // The request names the target and level being prepared; answer with a matching fresh item.
          const targetId = preparation.targetId ?? 't1';
          const level = preparation.level ?? 2;
          output = { item: { ...itemFor(targetId, level, ++generated), ...(preparation.difficultyBand ? { difficultyBand: preparation.difficultyBand } : {}) } };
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e06@example.test', password: 'a-long-e06-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }

    const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    projectId = project.projectId;
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap?.status === 'proposed' || snapshot.roadmap?.status === 'failed', 'Roadmap was not proposed.');
    expect(proposed.roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('prepares the first node in background after approval, lowest level first, and leaves locked nodes alone', async () => {
    // Nobody called prepareExercise: approving the roadmap is enough.
    const prepared = await eventually(() => client.getProject(projectId),
      (snapshot) => (snapshot.exercisePreparations ?? []).filter((entry) => entry.targetId === 't1' && entry.status === 'admitted').length >= 2,
      'Background preparation did not admit items for the available node.', 120_000);
    const entries = prepared.exercisePreparations ?? [];
    const forFirstNode = entries.filter((entry) => entry.targetId === 't1');
    // Low levels come first: a level 1 item exists by the time anything else is admitted.
    expect(forFirstNode.some((entry) => entry.level === 1)).toBe(true);
    // The node behind an unmet prerequisite is not prepared yet.
    expect(entries.filter((entry) => entry.targetId === 't2')).toEqual([]);
    // No preparation appears twice.
    const keys = entries.map((entry) => entry.workId);
    expect(new Set(keys).size).toBe(keys.length);
  }, 180_000);

  it('does not start the same background work again when nothing changed', async () => {
    const settled = await eventually(() => client.getProject(projectId),
      (snapshot) => (snapshot.exercisePreparations ?? []).every((entry) => entry.status !== 'pending') && (snapshot.exercisePreparations ?? []).length > 0,
      'Background preparation never settled.', 120_000);
    const calls = providerCalls.length;
    const count = settled.exercisePreparations?.length ?? 0;
    // Reading the project again and waiting must not trigger more generation.
    await delay(4_000);
    const later = await client.getProject(projectId);
    expect(later.exercisePreparations?.length ?? 0).toBe(count);
    expect(providerCalls.length).toBe(calls);
  }, 180_000);

  it('prepares three L1 and three L2 exercises once per available target', async () => {
    const snapshot = await client.getProject(projectId);
    const initial = snapshot.exercisePreparations!.filter((entry) => entry.targetId === 't1');
    expect(initial.filter((entry) => entry.level === 1 && entry.status === 'admitted')).toHaveLength(3);
    expect(initial.filter((entry) => entry.level === 2 && entry.status === 'admitted')).toHaveLength(3);
    expect(initial.map((entry) => entry.level)).toEqual([1, 1, 1, 2, 2, 2]);
  });

  it('prepares and administers a locked node test-out at requiredLevel without creating a learning session', async () => {
    const command = { commandId: newCommandId(), targetId: 't2', testOut: true };
    const receipt = await client.administerExercise(projectId, command);
    expect(receipt.status).toBe('accepted');
    expect(await client.administerExercise(projectId, command)).toEqual(receipt);
    const prepared = await eventually(() => client.getProject(projectId), (snapshot) => (snapshot.exercises ?? []).some((entry) => entry.targetId === 't2'), 'Test-out was not administered.');
    expect(prepared.focus.sessions).toEqual([]);
    expect(prepared.focus.activeSessionId).toBeNull();
    expect(prepared.exercisePreparations!.filter((entry) => entry.targetId === 't2')).toHaveLength(1);
    expect(prepared.exercisePreparations!.find((entry) => entry.targetId === 't2')).toMatchObject({ status: 'admitted', level: 3 });
    expect(prepared.exercises!.find((entry) => entry.targetId === 't2')).toMatchObject({ phase: 'awaiting_answer', item: { level: 3 } });
    const history = await client.getProjectEventHistory(projectId);
    expect(history.events.some((entry) => entry.type === 'exercise_preparation_requested')).toBe(true);
    expect(history.events.some((entry) => entry.type === 'exercise_administered')).toBe(true);
  }, 120_000);

  it('does not loop after failed missing-level preparation; only an explicit preparation creates new work', async () => {
    failPreparation = true;
    const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't2' });
    expect(receipt.status).toBe('accepted');
    const failed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations!.some((entry) => entry.workId === ('workId' in receipt ? receipt.workId : '') && entry.status === 'failed'), 'Failure was not exposed.');
    const count = failed.exercisePreparations!.length;
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't2' })).rejects.toMatchObject({ status: 409, details: { conflictType: 'exercise_unavailable' } });
    expect((await client.getProject(projectId)).exercisePreparations).toHaveLength(count);
    failPreparation = false;
    const explicit = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't2', level: 1 });
    const recovered = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations!.some((entry) => entry.workId === explicit.workId && entry.status === 'admitted'), 'Explicit preparation did not finish.');
    expect(recovered.exercisePreparations).toHaveLength(count + 1);
    expect(recovered.exercises).toHaveLength(failed.exercises?.length ?? 0);
    expect(recovered.focus.sessions).toEqual([]);
  }, 180_000);

  it('declares a nearest-band fallback, deduplicates active refill, and never retries its last hold', async () => {
    // The bands climb inside one level: with the level 1 pass recorded, a level 2 pass declared «Facile» asks the hard band of level 2,
    // which the pool does not have. That pass makes t1 learned (level 2 is its required level) and opens «subqueries»: a project of its
    // own, so that the main one keeps «subqueries» behind its prerequisite.
    const created = await client.createProject({ commandId: newCommandId(), topic: 'SQL bande', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    const id = created.projectId;
    await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not ready.');
    await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
    await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    await eventually(() => client.getProject(id), (snapshot) => (snapshot.exercisePreparations ?? []).filter((entry) => entry.targetId === 't1' && entry.status === 'admitted').length === 6, 'Background pool did not finish.');
    await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1' });
    const exerciseId = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't1' });
    expect((await client.getExercise(id, exerciseId)).item).toMatchObject({ level: 2, type: 'completion' });
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Closed evaluation did not finish.');
    // Background work started before this point (the pool of the node just opened too: three L1, three L2 and two L3 items) must be over
    // before drafts are held: only the band refill may be held below.
    await eventually(() => client.getProject(id), (snapshot) => snapshot.exercisePreparations!.filter((entry) => entry.targetId === 't2' && entry.status === 'admitted').length === 8
      && snapshot.exercisePreparations!.every((entry) => entry.status !== 'pending'), 'Background preparations did not settle.', 180_000);
    holdDrafts = true;
    holdDecision = true;
    const count = (await client.getProject(id)).exercisePreparations!.length;
    try {
      const fallback = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't1' });
      expect(await client.getExercise(id, fallback)).toMatchObject({ phase: 'awaiting_answer', difficultyNotice: 'band_unavailable' });
      await eventually(async () => heldDrafts.length, (value) => value === 1, 'Band refill was not queued.');
      await client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' });
      expect((await client.getProject(id)).exercisePreparations).toHaveLength(count + 1);
    } finally {
      holdDrafts = false;
      for (const pending of heldDrafts.splice(0)) pending.reply();
    }
    await eventually(() => client.getProject(id), (snapshot) => snapshot.exercisePreparations!.at(-1)?.status === 'hold', 'Refill hold was not exposed.');
    holdDecision = false;
    const calls = providerCalls.length;
    const again = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't1' });
    expect(await client.getExercise(id, again)).toMatchObject({ difficultyNotice: 'band_unavailable' });
    expect((await client.getProject(id)).exercisePreparations).toHaveLength(count + 1);
    expect(providerCalls.length).toBe(calls);
    await eventually(() => client.getProject(id), (snapshot) => snapshot.exercisePreparations!.every((entry) => entry.status !== 'pending'), 'Background preparations did not settle.');
  }, 300_000);

  it('keeps three background jobs below the four-slot cap, admits an interactive job, and lets chat continue', async () => {
    await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'tutor', endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    const disclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'tutor')!;
    await client.acknowledgeProviderDisclosure({ role: 'tutor', disclosureId: disclosure.disclosureId });
    const created = await client.createProject({ commandId: newCommandId(), topic: 'SQL concorrente', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    const id = created.projectId;
    await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not ready.');
    await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
    holdDrafts = true;
    try {
      await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
      await eventually(async () => heldDrafts.length, (count) => count === 3, 'Three background jobs did not start.');
      await delay(500);
      expect(heldDrafts).toHaveLength(3);
      expect(heldDrafts.every((entry) => entry.targetId === 't1')).toBe(true);
      const commands = await Promise.all([1, 2].map(() => client.administerExercise(id, { commandId: newCommandId(), targetId: 't2' })));
      expect(commands.every((receipt) => receipt.status === 'accepted')).toBe(true);
      expect(commands[0]!.refs.workId).toBe(commands[1]!.refs.workId);
      await eventually(async () => heldDrafts.length, (count) => count === 4, 'Interactive preparation did not use the reserved slot.');
      expect(heldDrafts.filter((entry) => entry.targetId === 't2')).toHaveLength(1);
      const pending = await client.getProject(id);
      expect(pending.exercisePreparations!.filter((entry) => entry.targetId === 't2')).toHaveLength(1);
      expect(pending.exercises ?? []).toEqual([]);
      const controller = new AbortController();
      const stream = await authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/events?after=${commands[0]!.seq - 1}&protocol=1`, { signal: controller.signal });
      const reader = stream.body!.getReader();
      const deadline = setTimeout(() => controller.abort(), 10_000);
      let events = '';
      try {
        while (!events.includes('event: exercise_preparation_requested')) {
          const next = await reader.read();
          if (next.done) break;
          events += new TextDecoder().decode(next.value);
        }
        expect(events).toContain('event: exercise_preparation_requested');
        expect(events).toContain('"status":"pending"');
      } finally { clearTimeout(deadline); controller.abort(); await reader.cancel().catch(() => undefined); }
      await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
      const focused = await client.getProject(id);
      await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId: focused.focus.activeSessionId!, expectedActivationVersion: focused.focus.activationVersion, text: 'Continuiamo mentre aspetto.' });
      const chatting = await eventually(() => client.getProject(id), (snapshot) => snapshot.conversation?.entries.some((entry) => entry.author === 'tutor') ?? false, 'Chat was blocked by preparation.');
      expect(chatting.exercises ?? []).toEqual([]);
      expect(chatting.conversation!.entries.some((entry) => entry.text === 'Continuiamo mentre aspetto.')).toBe(true);
      const interactive = heldDrafts.findIndex((entry) => entry.targetId === 't2');
      heldDrafts.splice(interactive, 1)[0]!.reply();
      const administered = await eventually(() => client.getProject(id), (snapshot) => (snapshot.exercises ?? []).some((entry) => entry.targetId === 't2'), 'Interactive item was not administered.');
      const exerciseId = administered.exercises!.find((entry) => entry.targetId === 't2')!.exerciseId;
      await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
      await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      expect(await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not pass waiting background work.')).toMatchObject({ evidence: { outcome: 'pass' } });
      expect(heldDrafts).toHaveLength(3);
    } finally {
      holdDrafts = false;
      for (const pending of heldDrafts.splice(0)) pending.reply();
    }
    await eventually(() => client.getProject(id), (snapshot) => snapshot.exercisePreparations!.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
  }, 180_000);

  it('prepares relaxed unlocks, including two L3 items for a requiredLevel 3 target', async () => {
    const before = await client.getProject(projectId);
    const known = new Set(before.exercisePreparations!.map((entry) => entry.workId));
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: before.focus.activationVersion, nodeId: 'subqueries', access: 'learner_request' });
    const settled = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations!.filter((entry) => !known.has(entry.workId) && entry.targetId === 't2' && entry.status === 'admitted').length === 8, 'Relaxed node pool did not finish.');
    expect(settled.focus.availability.find((entry) => entry.conceptId === 'subqueries')).toMatchObject({ availability: 'available_relaxed' });
    const newItems = settled.exercisePreparations!.filter((entry) => !known.has(entry.workId));
    expect(newItems.filter((entry) => entry.level === 1)).toHaveLength(3);
    expect(newItems.filter((entry) => entry.level === 2)).toHaveLength(3);
    expect(newItems.filter((entry) => entry.level === 3)).toHaveLength(2);
  }, 180_000);

  it('erases a session’s deferred administration and cancels its in-flight preparation', async () => {
    const focused = await client.getProject(projectId);
    const sessionId = focused.focus.activeSessionId!;
    // The test-out of t2 asked from the roadmap is still open: the chat starts no other trial until the learner concludes it.
    const open = focused.exercises!.filter((entry) => entry.phase === 'awaiting_answer');
    expect(open.map((entry) => entry.targetId)).toEqual(['t2']);
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't2' }))
      .rejects.toMatchObject({ status: 409, details: { conflictType: 'exercise_answer_required', factId: open[0]!.exerciseId } });
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: open[0]!.exerciseId, answer: { kind: 'dont_know' } });
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercises!.find((entry) => entry.exerciseId === open[0]!.exerciseId)!.phase === 'evaluated'
      && snapshot.exercisePreparations!.every((entry) => entry.status !== 'pending'), 'The open test-out was not concluded.');
    // Nothing of t2 at its current level (1) is left in the pool (a retirement is a fact the selection honours): the administration waits for a preparation.
    const database = createDatabase(environment.databaseUrl);
    try {
      await database.pool.query(
        `INSERT INTO exercise_item_retirements (project_id, item_id, work_id, reason, note, target_id, target_revision, level, retired_at)
         SELECT project_id, item_id, work_id, 'manual', 'test', target_id, target_revision, level, now() FROM exercise_preparations
         WHERE project_id=$1 AND status='admitted' AND target_id='t2' AND level=1 AND item_id IS NOT NULL`, [projectId]);
    } finally { await database.pool.end(); }
    holdDrafts = true;
    const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't2' });
    expect(receipt.status).toBe('accepted');
    await eventually(async () => heldDrafts.length, (count) => count === 1, 'Session preparation did not start.');
    expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session erased.');
    holdDrafts = false;
    for (const pending of heldDrafts.splice(0)) pending.reply();
    const erased = await client.getProject(projectId);
    expect(erased.focus.sessions.some((entry) => entry.sessionId === sessionId)).toBe(false);
    expect(erased.exercisePreparations!.some((entry) => entry.workId === receipt.refs.workId)).toBe(false);
    expect(erased.exercises!.some((entry) => entry.sessionId === sessionId)).toBe(false);
    expect(erased.exercisePreparations!.some((entry) => entry.targetId === 't1' && entry.level === 1 && entry.status === 'admitted')).toBe(true);
  }, 120_000);
});
