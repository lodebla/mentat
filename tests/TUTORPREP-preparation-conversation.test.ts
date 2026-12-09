// TUTORPREP: while a project is in preparation the learner writes to the Tutor. The first message opens the project's preparation session
// (the one session without a node), the Tutor reads the competenze and the roadmap and only explains, the approval closes the conversation
// and leaves it readable, and the database keeps every study or review session on a node.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, listSessions, readHistory, searchHistory, type HistoryCaller } from '../packages/db/src/index';
import { MentatApiError, MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
let performanceId = '';
/** What every Tutor request carried: the tools offered and the text of its messages. */
const tutorRequests: { tools: string[]; text: string }[] = [];
const TUTOR_ANSWER = 'Join viene prima perché le subquery la usano. Ora guarda la mappa e, se ti torna, approva la roadmap.';
/** While set, the Tutor's answer waits for it: the turn stays running and the next message is queued. */
let tutorHold: PromiseWithResolvers<void> | null = null;

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const payload = JSON.parse(body) as { model: string; tools?: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
    const tools = (payload.tools ?? []).map((tool) => tool.function.name);
    let name: string;
    let output: unknown;
    const answer = (tool: string, args: unknown): void => {
      const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: payload.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(chunk({ tool_calls: [{ index: 0, id: 'call-0', type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] }));
      response.write(chunk({}, 'tool_calls'));
      response.end('data: [DONE]\n\n');
    };
    if (tools.includes('explain')) {
      tutorRequests.push({ tools, text: payload.messages.map((message) => typeof message.content === 'string' ? message.content : message.content.map((part) => part.text ?? '').join('')).join('\n') });
      if (tutorHold) { const held = tutorHold.promise; void held.then(() => answer('explain', { conceptId: 'preparazione', intent: 'Indicare il passo', presentation: { message: TUTOR_ANSWER } })); return; }
      name = 'explain';
      output = { conceptId: 'preparazione', intent: 'Indicare il passo', presentation: { message: TUTOR_ANSWER } };
    } else if (tools[0] === 'propose_roadmap') {
      name = 'propose_roadmap';
      output = {
        version: '1',
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subqueries', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: ['joins'] }],
        targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }, { id: 't2', conceptId: 'subqueries', revision: '1', statement: 'Scrivere una subquery', requiredLevel: 2 }],
        performances: [{ id: performanceId, description: 'Scrivere query con join', conceptIds: ['joins', 'subqueries'] }],
      };
    } else { response.writeHead(500, { 'content-type': 'application/json' }); response.end('{"error":"unavailable"}'); return; }
    answer(name, output);
  });
});

describe('TUTORPREP: the Tutor conversation while the project is in preparation', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    const baseUrl = environment.baseUrl ?? '';
    const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: await createBootstrapCode(environment), email: 'tutorprep@example.test', password: 'a-tutorprep-password', birthYear: 1990 }) });
    expect(bootstrap.status).toBe(201);
    cookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    client = new MentatClient({ baseUrl, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find((credential) => credential.kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['tutor', 'tutor'], ['roadmap_generator', 'roadmap']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    // Every configured role is acknowledged, as the browser specs do: the roadmap generator too.
    const disclosures = await client.getProviderDisclosures();
    if (!disclosures.some((entry) => entry.role === 'tutor')) throw new Error('Missing tutor disclosure.');
    for (const disclosure of disclosures) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
    const { promise, resolve } = Promise.withResolvers<void>();
    provider.close(() => resolve());
    await promise;
  }, 30_000);

  it('opens the preparation session with the first message, answers from the competenze and the roadmap, prepares no exercise, and closes at the approval', async () => {
    const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Come si combinano le tabelle', expectedCapabilities: 'Scrivere query con join' } });
    const projectId = project.projectId;
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
    performanceId = crypto.randomUUID();
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query con join' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 90_000 }).not.toBe('pending');
    expect((await client.getProject(projectId)).roadmap).toMatchObject({ status: 'proposed' });
    expect((await client.getProject(projectId)).preparation).toBeUndefined();

    const first = await client.sendPreparationMessage(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, text: 'Perché Join viene prima di Subquery?' });
    const sessionId = first.refs.sessionId!;
    expect(sessionId).toBeTruthy();
    await expect.poll(async () => (await client.getProject(projectId)).preparation?.entries.map((entry) => [entry.author, entry.text]), { timeout: 60_000 })
      .toEqual([['learner', 'Perché Join viene prima di Subquery?'], ['tutor', TUTOR_ANSWER]]);
    const snapshot = await client.getProject(projectId);
    expect(snapshot.preparation).toMatchObject({ sessionId, status: 'idle' });
    // The preparation conversation is no session of the focus: no node is in study.
    expect(snapshot.focus).toMatchObject({ activeSessionId: null, sessions: [], activationVersion: 0 });

    // The Tutor was offered `explain` only and read the competenze, the roadmap with its nodes and prerequisites, and the step to take.
    expect(tutorRequests).toHaveLength(1);
    expect(tutorRequests[0]!.tools).toEqual(['explain']);
    for (const fact of ['"preparazione"', '"competenze"', '"confermate"', 'Scrivere query con join', '"da approvare"', '"titolo":"Subquery","prerequisiti":["Join"]',
      'Guardare la mappa della roadmap e approvarla, oppure chiedere una modifica.', 'Come si combinano le tabelle', 'Perché Join viene prima di Subquery?']) {
      expect(tutorRequests[0]!.text).toContain(fact);
    }

    // A second message stays in the same conversation.
    const second = await client.sendPreparationMessage(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, text: 'E dopo cosa faccio?' });
    expect(second.refs.sessionId).toBe(sessionId);
    await expect.poll(async () => (await client.getProject(projectId)).preparation?.entries.length, { timeout: 60_000 }).toBe(4);

    const database = createDatabase(environment.databaseUrl);
    try {
      const sessions = await database.pool.query('SELECT id, kind, node_id, status FROM learning_sessions WHERE project_id = $1', [projectId]);
      expect(sessions.rows).toEqual([{ id: sessionId, kind: 'preparation', node_id: null, status: 'active' }]);
      // Nothing but explanations: no exercise was prepared or administered, no study activity was recorded.
      const actions = await database.pool.query("SELECT DISTINCT action FROM tutor_entries WHERE session_id = $1 AND author = 'tutor'", [sessionId]);
      expect(actions.rows).toEqual([{ action: 'explain' }]);
      expect((await database.pool.query('SELECT 1 FROM exercise_administrations WHERE project_id = $1', [projectId])).rowCount).toBe(0);
      expect((await database.pool.query('SELECT 1 FROM exercise_preparations WHERE project_id = $1', [projectId])).rowCount).toBe(0);
      expect((await database.pool.query("SELECT 1 FROM project_events WHERE project_id = $1 AND event_type = 'study_activity_recorded'", [projectId])).rowCount).toBe(0);

      // A message the Tutor is still answering and one queued behind it when the roadmap is approved.
      tutorHold = Promise.withResolvers<void>();
      await client.sendPreparationMessage(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, text: 'Una domanda ancora in volo' });
      await expect.poll(() => tutorRequests.length, { timeout: 60_000 }).toBe(3);
      await client.sendPreparationMessage(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, text: 'Una domanda in coda' });
      await expect.poll(async () => (await client.getProject(projectId)).preparation?.entries.find((entry) => entry.text === 'Una domanda in coda')?.delivery).toBe('queued');

      const proposed = await client.getProject(projectId);
      await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
      tutorHold.resolve();
      tutorHold = null;
      const closed = await database.pool.query<{ status: string; suspended_at: Date | null }>('SELECT status, suspended_at FROM learning_sessions WHERE id = $1', [sessionId]);
      expect(closed.rows[0]).toMatchObject({ status: 'suspended' });
      expect(closed.rows[0]!.suspended_at).toBeInstanceOf(Date);
      const approved = await client.getProject(projectId);
      expect(approved.roadmap?.status).toBe('approved');
      // Its messages stay readable, in the snapshot and page by page; the closure resolved the queued one: nothing stays «in coda».
      const written = ['Perché Join viene prima di Subquery?', TUTOR_ANSWER, 'E dopo cosa faccio?', TUTOR_ANSWER, 'Una domanda ancora in volo', 'Una domanda in coda'];
      expect(approved.preparation?.entries.map((entry) => entry.text)).toEqual(written);
      expect(approved.preparation?.entries.filter((entry) => entry.author === 'learner').map((entry) => entry.delivery)).toEqual(['delivered', 'delivered', 'delivered', 'delivered']);
      expect((await database.pool.query("SELECT 1 FROM tutor_entries WHERE session_id = $1 AND delivery_status = 'queued'", [sessionId])).rowCount).toBe(0);
      expect((await database.pool.query("SELECT 1 FROM tutor_turns WHERE session_id = $1 AND status IN ('accepted', 'running')", [sessionId])).rowCount).toBe(0);
      expect((await client.getConversationPage(projectId, { sessionId, before: approved.preparation!.entries.at(-1)!.seq })).entries).toHaveLength(5);
      expect(approved.focus.sessions).toEqual([]);

      // The Tutor's history tools list and read the preparation conversation as what it is: kind `preparation`, no node.
      const account = await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [projectId]);
      const caller: HistoryCaller = { accountId: account.rows[0]!.account_id, projectId, limits: { listSessionsDefault: 10, listSessionsMax: 10, searchDefault: 10, searchMax: 10, excerptCharacters: 200, readDefault: 10, readMax: 10 } };
      const listed = await listSessions(database.pool, caller, {});
      expect(listed).toMatchObject({ sessions: [{ sessionId, kind: 'preparation', nodeId: null, active: false, messages: 6 }] });
      const read = await readHistory(database.pool, caller, { sessionId });
      expect(read).toMatchObject({ session: { sessionId, kind: 'preparation', nodeId: null } });
      expect(('items' in read ? read.items : []).map((item) => item.text)).toEqual(written);
      const found = await searchHistory(database.pool, caller, { query: 'coda' });
      expect(found).toMatchObject({ results: [{ sessionId, kind: 'preparation', nodeId: null, author: 'learner' }] });
      // After the approval the preparation conversation takes no message.
      const refused = await client.sendPreparationMessage(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, text: 'Ancora una domanda' }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(MentatApiError);
      expect((refused as MentatApiError).status).toBe(409);
      expect(tutorRequests).toHaveLength(3);
    } finally { await database.pool.end(); }
  }, 240_000);

  it('refuses a study or review session without a node and a preparation session with one', async () => {
    const project = await client.createProject({ commandId: newCommandId(), topic: 'Reti', goal: { expectedKnowledge: 'TCP', expectedCapabilities: 'Leggere un handshake' } });
    await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 60_000 }).toBe('ready');
    const database = createDatabase(environment.databaseUrl);
    try {
      const account = (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [project.projectId])).rows[0]!.account_id;
      const insert = (kind: string, nodeId: string | null, version: number) => database.pool.query(
        `INSERT INTO learning_sessions (id, account_id, project_id, node_id, status, activation_version, started_at, activated_at, kind)
         VALUES ($1, $2, $3, $4, 'suspended', $5, now(), now(), $6)`, [crypto.randomUUID(), account, project.projectId, nodeId, version, kind]);
      await expect(insert('study', null, 1)).rejects.toThrow(/learning_sessions_node_by_kind_check/);
      await expect(insert('review', null, 1)).rejects.toThrow(/learning_sessions_node_by_kind_check/);
      await expect(insert('preparation', 'joins', 0)).rejects.toThrow(/learning_sessions_node_by_kind_check/);
      await expect(insert('study', 'joins', 0)).rejects.toThrow(/learning_sessions_activation_version_check/);
      await insert('preparation', null, 0);
      await expect(insert('preparation', null, 0)).rejects.toThrow(/learning_sessions_one_preparation_per_project_idx/);
    } finally { await database.pool.end(); }
  }, 120_000);
});
