// R14: acceptance via API pubbliche con Postgres e worker reali; il provider controllato trattiene e rilascia le risposte.
// - `GET /api/projects/:id/archive-impact` → `{ action: 'Archivia' | 'Rimuovi dalla vista', retained: string[], excludedFromOrdinaryUse: true }`:
//   è il riepilogo dell'unica conferma, con `retained` che comprende 'repository_copy' e 'answers';
// - i comandi su un progetto archiviato rispondono 409 `{ conflictType: 'project_archived' }` (vincolo di dominio);
// - cancellazione: si usa la cancellazione mirata `mentat erase --project <id>`, che invalida i lavori del progetto (vedi decisions/R14.md).
// L'assenza di commit tardivi si verifica dopo che la risposta trattenuta è stata consegnata al worker e che il job che la attendeva
// è terminato; dopo la cancellazione la si osserva sulle tabelle con `project_id`.
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
type ProviderInput = { model: string; tools?: { function: { name: string } }[] };
type Held = { respond(): void; delivered: boolean };
type Account = { client: MentatClient; fetch: typeof fetch };

const TUTOR_MODEL = 'r14-tutor-model';
const ROADMAP_MODEL = 'r14-roadmap-model';
const PERFORMANCE_ID = crypto.randomUUID();
const TUTOR_TEXT = 'Come lo useresti?';
const MEMORY_WORD = 'replicazione';
const MEMORY_MARKER = 'segnaposto_r14_7c2e';
const ARCHIVED_TOPIC = 'Progetto da archiviare';
const LATE_TARGET = 'Controllare il flusso tardivo';
const ASK: ScriptedCall = { name: 'ask', args: { conceptId: 'node-a', intent: 'Verificare', presentation: { message: TUTOR_TEXT }, response: { kind: 'free_text' } } };
const ROADMAP = {
  version: '1',
  concepts: [
    { id: 'node-a', title: 'Replica', estimatedMinutes: 25, prerequisiteIds: [] },
    { id: 'node-b', title: 'Controllo', estimatedMinutes: 25, prerequisiteIds: [] },
  ],
  targets: [
    { id: 'target-a', conceptId: 'node-a', revision: '1', statement: 'Capire la replica', requiredLevel: 2 },
    { id: 'target-b', conceptId: 'node-b', revision: '1', statement: LATE_TARGET, requiredLevel: 2 },
  ],
  performances: [{ id: PERFORMANCE_ID, description: 'Descrivere il flusso', conceptIds: ['node-a', 'node-b'] }],
};
const PATCH = { operations: [{ type: 'remove_concept', conceptId: 'node-b' }] };

let environment: TestEnvironment;
let client: MentatClient;
let baseUrl = '';
let cookie = '';
let providerCallId = 0;
let holdGenerations = false;
let database: DatabaseConnection;
/** Bodies of the Roadmap requests: each test counts only those carrying its own topic or request text. */
const generationBodies: string[] = [];
const generationRequests = (sentinels: readonly string[]): number => generationBodies.filter((body) => sentinels.some((sentinel) => body.includes(sentinel))).length;
const held: Held[] = [];
const tutorScripts: ScriptedCall[] = [];
const tutorRequests: string[] = [];

function fetchWithCookie(getCookie: () => string, setCookie: (value: string) => void): typeof fetch {
  return async (input, init = {}) => {
    const headers = new Headers(init.headers);
    const current = getCookie();
    if (current) headers.set('cookie', current);
    const response = await fetch(input, { ...init, headers });
    const header = response.headers.get('set-cookie');
    if (header) setCookie(header.split(';', 1)[0] ?? '');
    return response;
  };
}
const authenticatedFetch = fetchWithCookie(() => cookie, (value) => { cookie = value; });

function respondWithToolCall(response: ServerResponse, model: string, call: ScriptedCall): void {
  const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'r14-controlled', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } } : {}) })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(chunk({ tool_calls: [{ index: 0, id: `r14-call-${++providerCallId}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, null));
  response.write(chunk({}, 'tool_calls'));
  response.end('data: [DONE]\n\n');
}

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    const tools = (input.tools ?? []).map((tool) => tool.function.name);
    if (input.model === ROADMAP_MODEL && (tools.includes('propose_roadmap_patch') || tools.includes('propose_roadmap'))) {
      generationBodies.push(body);
      const call = tools.includes('propose_roadmap_patch') ? { name: 'propose_roadmap_patch', args: PATCH } : { name: 'propose_roadmap', args: ROADMAP };
      if (!holdGenerations) {
        respondWithToolCall(response, input.model, call);
        return;
      }
      const entry: Held = {
        delivered: false,
        respond: () => { if (!response.destroyed && !response.writableEnded) respondWithToolCall(response, input.model, call); },
      };
      response.on('finish', () => { entry.delivered = true; });
      held.push(entry);
      return;
    }
    if (input.model === TUTOR_MODEL && tools.includes('ask')) {
      tutorRequests.push(body);
      const next = tutorScripts.shift() ?? ASK;
      if (!tools.includes(next.name)) {
        response.writeHead(400).end(`Tool not offered: ${next.name}`);
        return;
      }
      respondWithToolCall(response, input.model, next);
      return;
    }
    response.writeHead(400).end('Unexpected model or tool set.');
  });
});

async function acknowledgeAllProviderDisclosures(account: MentatClient): Promise<void> {
  for (const disclosure of await account.getProviderDisclosures()) {
    await account.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }
}

async function signInNewAccount(email: string, password: string): Promise<Account> {
  await client.createAccount({ email, password, birthYear: 1992 });
  let jar = '';
  const jarFetch = fetchWithCookie(() => jar, (value) => { jar = value; });
  const account = new MentatClient({ baseUrl, fetch: jarFetch });
  await account.login({ identifier: email, password });
  await acknowledgeAllProviderDisclosures(account);
  return { client: account, fetch: jarFetch };
}

async function readyWithPerformances(account: MentatClient, topic: string): Promise<string> {
  const { projectId } = await account.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Capire la replica', expectedCapabilities: 'Descrivere il flusso' } });
  await expect.poll(async () => (await account.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
  await account.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: PERFORMANCE_ID, statement: 'Descrivere il flusso' }] });
  return projectId;
}

async function startStudy(topic: string): Promise<{ projectId: string; sessionId: string }> {
  const projectId = await readyWithPerformances(client, topic);
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 90_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId, sessionId: activation.refs.sessionId! };
}

/** Returns the Tutor requests of the turn: the result of each tool call reaches the model in the request that follows it. The turn is
 * over (conversation idle with one more Tutor entry) before returning, so no request of it can take a step scripted for the next one. */
async function sendTurn(projectId: string, sessionId: string, text: string, calls: readonly ScriptedCall[]): Promise<string[]> {
  const tutorEntries = async () => (await client.getProject(projectId)).conversation?.entries.filter((entry) => entry.author === 'tutor').length ?? 0;
  const answeredBefore = await tutorEntries();
  const first = tutorRequests.length;
  tutorScripts.push(...calls);
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
  await expect.poll(() => tutorRequests.length - first, { timeout: 90_000 }).toBe(calls.length);
  await expect.poll(async () => (await client.getProject(projectId)).conversation?.status === 'idle' && await tutorEntries() === answeredBefore + 1, { timeout: 90_000 }).toBe(true);
  return tutorRequests.slice(first);
}

async function postProjectCommand(projectId: string, name: string, body: object, fetchImpl: typeof fetch = authenticatedFetch): Promise<Response> {
  return fetchImpl(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}/commands/${name}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

/** A tab that keeps the project stream open in the background. */
async function openStream(fetchImpl: typeof fetch, projectId: string, after: number): Promise<{ text(): string; close(): void }> {
  const controller = new AbortController();
  const response = await fetchImpl(`${baseUrl}/api/projects/${projectId}/events?after=${after}`, { signal: controller.signal });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        transcript += decoder.decode(value, { stream: true });
      }
    } catch {
      // Aborted when the tab closes.
    }
  })();
  return { text: () => transcript, close: () => controller.abort() };
}

async function statusOf(fetchImpl: typeof fetch, path: string): Promise<number> {
  const response = await fetchImpl(`${baseUrl}${path}`);
  await response.body?.cancel();
  return response.status;
}

async function eventTypesAfter(projectId: string, seq: number): Promise<string[]> {
  const types: string[] = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(projectId, before, 100, { includeArchived: true });
    types.push(...page.events.filter((event) => event.seq > seq).map((event) => event.type));
    if (page.nextBefore === null) break;
    before = page.nextBefore;
  }
  return types;
}

/** Delivers the held provider answers to whoever still waits, then waits until the job that received one is over: from then on the
 * worker can no longer commit anything for that work. */
async function releaseLateAnswers(workId: string): Promise<void> {
  holdGenerations = false;
  const late = held.splice(0);
  for (const entry of late) entry.respond();
  await expect.poll(() => late.some((entry) => entry.delivered), { timeout: 90_000 }).toBe(true);
  await expect.poll(async () => Number((await database.pool.query(`SELECT count(*) FROM pgboss.job WHERE data->>'workId' = $1 AND state IN ('created', 'retry', 'active')`, [workId])).rows[0].count), { timeout: 90_000 }).toBe(0);
}

describe('R14 acceptance: archiviare conserva e ferma, la cancellazione invalida i lavori, nessun risultato tardivo', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    database = createDatabase(environment.databaseUrl);
    baseUrl = environment.baseUrl!;
    client = new MentatClient({ baseUrl, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'r14@example.test', password: 'a-long-r14-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['tutor', TUTOR_MODEL], ['roadmap_generator', ROADMAP_MODEL]] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model,
        endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    await acknowledgeAllProviderDisclosures(client);
  }, 120_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (provider.listening) {
      const closed = once(provider, 'close');
      provider.closeAllConnections();
      provider.close();
      await closed;
    }
  }, 60_000);

  it('archivia con un solo comando informato, conserva lo storico e scarta i risultati tardivi anche dopo la riconsegna del lavoro', async () => {
    const archived = await startStudy(ARCHIVED_TOPIC);
    await sendTurn(archived.projectId, archived.sessionId, `Nel mio progetto uso la ${MEMORY_WORD} con ${MEMORY_MARKER}`, [ASK]);
    const active = await startStudy('Progetto attivo');
    // Before archiving, the other project does find this history (the later refusal is not vacuous).
    const found = await sendTurn(active.projectId, active.sessionId, 'Ti ricordi cosa usavo?', [
      { name: 'search_history', args: { query: MEMORY_WORD, scope: 'all' } }, ASK,
    ]);
    expect(found[1]).toContain(MEMORY_MARKER);

    // A patch is being generated: the provider answer is held, the worker crashes and the work is redelivered.
    holdGenerations = true;
    const beforePatch = await client.getProject(archived.projectId);
    const sentinels = [ARCHIVED_TOPIC, 'Togli il nodo di controllo', 'Aggiungi un nodo'];
    const requestsBefore = generationRequests(sentinels);
    const patchReceipt = await client.requestRoadmapPatch(archived.projectId, { commandId: newCommandId(), expectedRoadmapVersion: beforePatch.roadmap!.version, request: 'Togli il nodo di controllo' });
    await expect.poll(() => generationRequests(sentinels), { timeout: 90_000 }).toBe(requestsBefore + 1);
    await environment.killWorkers();
    await environment.startWorker();
    await expect.poll(() => generationRequests(sentinels), { timeout: 90_000 }).toBe(requestsBefore + 2);

    // One informed confirmation, one idempotent command.
    const impactResponse = await authenticatedFetch(`${baseUrl}/api/projects/${archived.projectId}/archive-impact`);
    expect(impactResponse.status).toBe(200);
    const impact = await impactResponse.json() as { action: string; retained: string[]; excludedFromOrdinaryUse: boolean };
    expect(['Archivia', 'Rimuovi dalla vista']).toContain(impact.action);
    expect(impact.retained).toEqual(expect.arrayContaining(['repository_copy', 'answers']));
    expect(impact.excludedFromOrdinaryUse).toBe(true);
    const beforeArchive = await client.getProject(archived.projectId);
    const staleTab = await openStream(authenticatedFetch, archived.projectId, beforeArchive.asOfSeq);
    const commandId = newCommandId();
    const result = await client.archiveProject(archived.projectId, { commandId });
    expect(result).toMatchObject({ retained: true, excludedFromOrdinaryUse: true, lifecycle: { transition: 'archived', objectId: archived.projectId } });
    expect(await client.archiveProject(archived.projectId, { commandId })).toEqual(result);

    // The held answers arrive after archiving: nothing is committed, no view changes.
    await releaseLateAnswers(patchReceipt.workId!);
    const archivedView = await client.getProject(archived.projectId, { includeArchived: true });
    expect(archivedView.archivedAt).toBe(result.lifecycle.occurredAt);
    expect(archivedView.roadmap).toEqual(beforeArchive.roadmap);
    expect(archivedView.roadmapPatch).toEqual(beforeArchive.roadmapPatch);
    expect(archivedView.roadmapPatch?.status).not.toBe('proposed');
    expect(archivedView.conversation?.entries.some((entry) => entry.text?.includes(MEMORY_MARKER))).toBe(true);
    expect((await eventTypesAfter(archived.projectId, result.receipt.seq)).filter((type) => /roadmap|patch|exercise|pretest|session|tutor|artifact/.test(type))).toEqual([]);
    expect(staleTab.text()).not.toContain('roadmap_patch_recorded');
    staleTab.close();

    // Out of the active views, kept in the archive area; a stale tab cannot reconnect.
    expect((await client.listProjects()).map(({ projectId }) => projectId)).toEqual(expect.arrayContaining([active.projectId]));
    expect((await client.listProjects()).map(({ projectId }) => projectId)).not.toContain(archived.projectId);
    expect((await client.listProjects({ includeArchived: true })).find(({ projectId }) => projectId === archived.projectId)?.archivedAt).toBe(result.lifecycle.occurredAt);
    expect(await statusOf(authenticatedFetch, `/api/projects/${archived.projectId}/events?after=${beforeArchive.asOfSeq}`)).toBe(404);

    // No new generation, patch, exercise or study activity: a domain refusal, not a silent acceptance.
    const roadmapVersion = beforeArchive.roadmap!.version;
    const refused: [string, object][] = [
      ['generate_roadmap', { commandId: newCommandId(), expectedPerformanceVersion: 1, expectedRoadmapVersion: roadmapVersion, modification: 'Aggiungi un nodo' }],
      ['request_roadmap_patch', { commandId: newCommandId(), expectedRoadmapVersion: roadmapVersion, request: 'Aggiungi un nodo' }],
      ['prepare_exercise', { commandId: newCommandId(), targetId: 'target-a', level: 2 }],
      ['activate_session', { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-b' }],
      ['send_tutor_message', { commandId: newCommandId(), sessionId: archived.sessionId, expectedActivationVersion: 1, text: 'Riprendiamo?' }],
    ];
    for (const [name, body] of refused) {
      const response = await postProjectCommand(archived.projectId, name, body);
      expect(response.status, name).toBe(409);
      expect(await response.json(), name).toMatchObject({ conflictType: 'project_archived' });
    }
    expect(generationRequests(sentinels)).toBe(requestsBefore + 2);

    // Its history no longer reaches the other projects, with no second command or confirmation.
    const searched = await sendTurn(active.projectId, active.sessionId, 'E adesso, ti ricordi?', [
      { name: 'search_history', args: { query: MEMORY_WORD, scope: 'all' } },
      { name: 'read_history', args: { sessionId: archived.sessionId } },
      ASK,
    ]);
    expect(searched.slice(1).join('\n')).not.toContain(MEMORY_MARKER);
    expect(searched[1]).not.toContain(archived.sessionId);

    // Another account learns nothing through snapshot, history, stream or a replayed receipt.
    const other = await signInNewAccount('r14-other@example.test', 'a-long-r14-other-password');
    for (const path of [`/api/projects/${archived.projectId}?includeArchived=true`, `/api/projects/${archived.projectId}/events/history?includeArchived=true`, `/api/projects/${archived.projectId}/events?after=0`]) {
      expect(await statusOf(other.fetch, path), path).toBe(404);
    }
    const foreignReplay = await postProjectCommand(archived.projectId, 'archive', { commandId }, other.fetch);
    expect(foreignReplay.status).toBe(404);
    expect(await foreignReplay.text()).not.toContain(ARCHIVED_TOPIC);
  }, 300_000);

  it('la cancellazione mirata del progetto invalida i lavori: una risposta tardiva, anche dopo la riconsegna, non ricrea progetto né roadmap', async () => {
    const doomed = await signInNewAccount('r14-erased@example.test', 'a-long-r14-erased-password');
    const projectId = await readyWithPerformances(doomed.client, 'Progetto da cancellare');

    holdGenerations = true;
    const sentinels = ['Progetto da cancellare'];
    const requestsBefore = generationRequests(sentinels);
    const generation = await doomed.client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(() => generationRequests(sentinels), { timeout: 90_000 }).toBe(requestsBefore + 1);
    await environment.killWorkers();
    await environment.startWorker();
    await expect.poll(() => generationRequests(sentinels), { timeout: 90_000 }).toBe(requestsBefore + 2);
    const staleTab = await openStream(doomed.fetch, projectId, (await doomed.client.getProject(projectId)).asOfSeq);

    // The erasure completes while the provider still holds its answers (account erasure is F23's: decisions/R14.md).
    expect(await environment.runCli(['erase', '--project', projectId])).toBe('Project erased.');
    const { pool } = createDatabase(environment.databaseUrl);
    try {
      expect((await pool.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rowCount).toBe(0);
      // The targeted erasure keeps one content-free tombstone per commandId (F21), so no commandId is ever reused: nothing else may stay.
      const tombstones = `command_type = 'erased' AND payload = '{}'::jsonb AND receipt = '{}'::jsonb AND work_id IS NULL`;
      const tombstonesBefore = (await pool.query(`SELECT 1 FROM commands WHERE project_id = $1 AND ${tombstones}`, [projectId])).rowCount;

      await releaseLateAnswers(generation.workId!);
      const columns = await pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'project_id'`,
      );
      const recreated: string[] = [];
      for (const { table_name: table } of columns.rows) {
        const { rows } = await pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM "${table}" WHERE project_id::text = $1${table === 'commands' ? ` AND NOT (${tombstones})` : ''}`, [projectId]);
        if (rows[0]!.count > 0) recreated.push(table);
      }
      expect((await pool.query(`SELECT 1 FROM commands WHERE project_id = $1 AND ${tombstones}`, [projectId])).rowCount).toBe(tombstonesBefore);
      expect(recreated).toEqual([]);
      expect((await pool.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rowCount).toBe(0);
    } finally {
      await pool.end();
    }

    // Neither the open tab, nor its reconnection, nor the owner, nor another account sees anything.
    expect(staleTab.text()).not.toContain(LATE_TARGET);
    staleTab.close();
    expect(await statusOf(doomed.fetch, `/api/projects/${projectId}?includeArchived=true`)).toBe(404);
    expect(await statusOf(doomed.fetch, `/api/projects/${projectId}/events?after=0`)).toBe(404);
    expect(await statusOf(doomed.fetch, `/api/projects/${projectId}/events/history?includeArchived=true`)).toBe(404);
    expect(await statusOf(authenticatedFetch, `/api/projects/${projectId}?includeArchived=true`)).toBe(404);
  }, 300_000);
});
