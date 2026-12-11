// T17 API tests of the Tutor's history tools: filters, pagination, isolation, exclusions, placeholders, shown outcomes, read cap,
// and the copies a read leaves behind. The controlled provider is the model boundary; the tool results are read from the request
// that follows each call. Also the T17 acceptance: a search from another project reaches the authorized history and stops at an
// exclusion, and reading history changes nothing.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

interface Call { name: string; args: object }
interface Hit { entryId: string; seq: number; sessionId: string; projectId: string; project: string; nodeId: string; at: string | null; author: string; excerpt: string }
interface Listed { sessionId: string; projectId: string; project: string; nodeId: string; startedAt: string; endedAt: string | null; active: boolean; messages: number; recap: string | null }
interface Item { kind: string; seq: number; at: string | null; entryId?: string; author?: string; text?: string; attachments?: string[]; sourcesRead?: string[]; targetId?: string; level?: number; result?: string }
interface Result { error?: string; sessions?: Listed[]; results?: Hit[]; items?: Item[]; session?: { sessionId: string; project: string; nodeId: string }; earlier?: number; later?: number;
  questions?: { exerciseId: string; targetId: string; conceptId: string | null; outcome: string; item: { prompt: string } }[] }

const MARKER = 'ricordoCondiviso_41b7';
const ATTACHMENT_TEXT = 'contenutoAllegato_9d2e';
const CONTINUITY_MARKER = 'CONTINUITA-T17';
const performanceId = crypto.randomUUID();
const DAY = 24 * 60 * 60 * 1000;
/** When the script is empty the Tutor asks, about the node the request says is active. */
const ask = (conceptId: string): Call => ({ name: 'ask', args: { conceptId, intent: 'Verificare', presentation: { message: 'Cosa ricordi?' }, response: { kind: 'free_text' } } });
const poolItem = {
  itemId: 't17-item', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
};

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let database: DatabaseConnection;
let now = new Date('2026-01-02T03:04:05.000Z');
const cookies = new Map<MentatClient, string>();
const tutorScript: Call[] = [];
const tutorRequests: string[] = [];
/** A barrier in the provider: the answer to the request with this index waits until released. */
let hold: { at: number; arrived: () => void; released: Promise<void> } | null = null;
function holdAt(at: number): { arrived: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  let arrive: () => void = () => undefined;
  const arrived = new Promise<void>((resolve) => { arrive = resolve; });
  hold = { at, arrived: arrive, released: new Promise<void>((resolve) => { release = resolve; }) };
  return { arrived, release };
}

/** The node of the context a Tutor request carries; a project without a roadmap has «node-a». */
function activeNode(messages: { role: string; content: string | { text?: string }[] }[]): string {
  const user = messages.find((message) => message.role === 'user')!;
  const text = typeof user.content === 'string' ? user.content : user.content.map((part) => part.text ?? '').join('');
  const context = JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n'))) as { node?: { concept?: { id?: string } } };
  return context.node?.concept?.id ?? 'node-a';
}

/** The entries of the conversation as the Tutor received them in a request. */
function contextEntries(body: string): { text: string; entryId: string; replyToEntryId?: string }[] {
  const messages = (JSON.parse(body) as { messages: { role: string; content: string | { text?: string }[] }[] }).messages;
  const user = messages.find((message) => message.role === 'user')!;
  const text = typeof user.content === 'string' ? user.content : user.content.map((part) => part.text ?? '').join('');
  return (JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n'))) as { conversation: { entries: { text: string; entryId: string; replyToEntryId?: string }[] } }).conversation.entries;
}

function connect(cookie: string): MentatClient {
  const connected = new MentatClient({ baseUrl: environment.baseUrl!, fetch: (input, init = {}) => { const headers = new Headers(init.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
  cookies.set(connected, cookie);
  return connected;
}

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

/** The models are the instance's (set by the administrator); every learner reads and accepts the disclosures of the roles. */
async function acknowledgeDisclosures(learner: MentatClient): Promise<void> {
  for (const disclosure of await learner.getProviderDisclosures()) await learner.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
}

async function configure(administrator: MentatClient, endpointCredentialId: string): Promise<void> {
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
    await administrator.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  await acknowledgeDisclosures(administrator);
}

/** A project with an active session on `node-a`; there is no roadmap. */
async function plain(learner: MentatClient, topic: string): Promise<{ projectId: string; sessionId: string }> {
  const project = await learner.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Storico', expectedCapabilities: 'Ricordare' } });
  await eventually(() => learner.getProject(project.projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  const activation = await learner.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId: project.projectId, sessionId: activation.refs.sessionId! };
}

/** The result the model received for a call: the tool message of the request that followed it. */
function resultOf(body: string): Result {
  const messages = (JSON.parse(body) as { messages: { role: string; content: string | { text?: string }[] }[] }).messages;
  const tool = messages.findLast((message) => message.role === 'tool' || message.role === 'toolResult')!;
  const text = typeof tool.content === 'string' ? tool.content : tool.content.map((part) => part.text ?? '').join('');
  return JSON.parse(text.slice(text.indexOf('>') + 1, text.lastIndexOf('<'))) as Result;
}

/** Sends a message; the Tutor makes each call in turn and then asks. Returns the results the model received, one per call. */
async function say(learner: MentatClient, projectId: string, sessionId: string, text: string, calls: Call[] = [], extra: { attachments?: { name: string; contentBase64: string }[]; replyToEntryId?: string } = {}): Promise<Result[]> {
  const first = tutorRequests.length;
  const snapshot = await learner.getProject(projectId);
  const before = snapshot.conversation!.entries.at(-1)?.seq ?? 0;
  tutorScript.push(...calls);
  await learner.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: snapshot.focus.activationVersion, text, ...(extra.attachments ? { attachments: extra.attachments } : {}), ...(extra.replyToEntryId ? { replyToEntryId: extra.replyToEntryId } : {}) });
  await expect.poll(() => tutorRequests.length - first, { timeout: 60_000 }).toBe(calls.length + 1);
  // The log is paged: the answer is the Tutor entry that closes it, after the sequence the log had.
  await expect.poll(async () => { const last = (await learner.getProject(projectId)).conversation!.entries.at(-1); return last?.author === 'tutor' && last.seq > before; }, { timeout: 60_000 }).toBe(true);
  await expect.poll(async () => (await learner.getProject(projectId)).conversation!.status, { timeout: 60_000 }).toBe('idle');
  return calls.map((_, index) => resultOf(tutorRequests[first + 1 + index]!));
}

const consult = async (learner: MentatClient, projectId: string, sessionId: string, call: Call): Promise<Result> => (await say(learner, projectId, sessionId, 'Consulta lo storico', [call]))[0]!;

describe('T17 history tools', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', async () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        let name = input.tools[0]!.function.name;
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; targetId?: string; targetRevision?: string; level?: number; difficultyBand?: string; concept?: object; draft?: object } : {};
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1',
          concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [
            { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
            { id: 't2', conceptId: 'subquery', revision: '1', statement: 'Spiegare una subquery', requiredLevel: 2 },
          ],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery'] }],
        };
        else if (input.model === 'summary') output = { summary: `${CONTINUITY_MARKER}: stavamo confrontando LEFT e INNER JOIN.` };
        else if (input.model === 'tutor') {
          tutorRequests.push(body);
          if (hold && tutorRequests.length === hold.at) { const barrier = hold; hold = null; barrier.arrived(); await barrier.released; }
          const next = tutorScript.shift() ?? ask(activeNode(input.messages));
          // A provider failure in the middle of the script.
          if (next.name === 'provider_error') { response.writeHead(503); response.end('provider unavailable'); return; }
          name = next.name;
          output = next.args;
        }
        // The draft keeps what was asked (target, revision, band); a pretest probe (it comes with its concept) is a short open question at
        // level 2, any other level-2 request a completion.
        else if (name === 'submit_exercise_draft') {
          const asked = { itemId: preparation.itemId, ...(preparation.targetId ? { knowledgeTarget: preparation.targetId } : {}),
            ...(preparation.targetRevision ? { targetRevision: String(preparation.targetRevision) } : {}), ...(preparation.difficultyBand ? { difficultyBand: preparation.difficultyBand } : {}) };
          output = { item: preparation.concept
            ? { ...poolItem, options: undefined, ...asked, level: 2, memoryMeasurement: 'recall', type: 'open_short', prompt: 'Che cosa succede alle righe senza corrispondenza?', estimatedDurationSeconds: 40,
                referenceAnswer: 'Restano, con NULL a destra.', evaluation: { criteria: [{ id: 'c1', text: 'Dice che restano', measurement: 'recall' }, { id: 'c2', text: 'Nomina i NULL', measurement: 'recall' }] } }
            : preparation.level === 2
            ? { ...poolItem, options: undefined, ...asked, level: 2, memoryMeasurement: 'recall', type: 'completion', prompt: 'Quale join conserva le righe di sinistra?', ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }] }
            : { ...poolItem, ...asked } };
        }
        else if (name === 'submit_verdict') output = { criteria: [{ id: 'c1', met: false, quote: null }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] };
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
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
    // Small defaults prove the limits are configuration, not constants.
    environment = await createTestEnvironment({
      startWeb: true, startWorker: true, clock: { now: () => now },
      limits: { history: { listSessionsDefault: 2, searchDefault: 2, readDefault: 4 } },
    });
    database = createDatabase(environment.databaseUrl);
    const bootstrap = await fetch(`${environment.baseUrl}/api/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: await createBootstrapCode(environment), email: 't17-history@example.test', password: 'a-long-t17-password', birthYear: 1990 }) });
    expect(bootstrap.status).toBe(201);
    client = connect(bootstrap.headers.get('set-cookie')?.split(';', 1)[0] ?? '');
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    await configure(client, credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId);
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.closeAllConnections(); server.close(); await closed; }
  }, 60_000);

  // T17 acceptance: its own marker, so that the other tests' searches for MARKER never meet it.
  const ACCEPTANCE_MARKER = 'ricordoAccettazione_5e2a';
  // The part of the marker a search can use: the provider request repeats a call's arguments, so a query with the whole marker would put it in the
  // request the exclusion check inspects.
  const ACCEPTANCE_WORD = 'ricordoAccettazione';

  /** `say`, returning the bodies of the requests of the turn: the tool results reach the model in the request that follows each call. */
  async function sayRaw(projectId: string, sessionId: string, text: string, calls: Call[]): Promise<string[]> {
    const first = tutorRequests.length;
    await say(client, projectId, sessionId, text, calls);
    return tutorRequests.slice(first);
  }

  it('a search from another project finds the authorized session, and stops reaching it once its project is excluded, by search or by ID', async () => {
    const source = await plain(client, 'Progetto con il ricordo');
    await say(client, source.projectId, source.sessionId, `Lavoro con ${ACCEPTANCE_MARKER} ogni giorno`);

    const other = await plain(client, 'Altro progetto del ricordo');
    // Every session of the account is listed (the configured default is 2, and the clock does not move between sessions).
    const reading: Call[] = [
      { name: 'list_sessions', args: { scope: 'all', limit: 50 } },
      { name: 'search_history', args: { query: ACCEPTANCE_WORD, scope: 'all' } },
      { name: 'read_history', args: { sessionId: source.sessionId } },
    ];
    const found = await sayRaw(other.projectId, other.sessionId, 'Ti ricordi cosa ti avevo detto?', reading);
    expect(found[1]).toContain(source.sessionId);
    expect(found[2]).toContain(ACCEPTANCE_MARKER);
    expect(found[3]).toContain(ACCEPTANCE_MARKER);

    await client.setSearchExclusion(source.projectId, { commandId: newCommandId(), excludeFromOtherProjectsSearch: true });
    const refused = await sayRaw(other.projectId, other.sessionId, 'E adesso?', reading);
    expect(refused.slice(1).join('\n')).not.toContain(ACCEPTANCE_MARKER);
    expect(refused[1]).not.toContain(source.sessionId);

    // The excluded project still reads its own history.
    const own = await sayRaw(source.projectId, source.sessionId, 'Cerca nel mio storico', [{ name: 'search_history', args: { query: ACCEPTANCE_MARKER } }]);
    expect(own[1]).toContain(ACCEPTANCE_MARKER);
  }, 300_000);

  it('reading history changes no evidence, progress, mastery, memory or availability', async () => {
    const { projectId, sessionId } = await plain(client, 'Letture senza effetti');
    await say(client, projectId, sessionId, `Appunto ${ACCEPTANCE_MARKER} da rileggere`);
    const pedagogical = /evidence|progress|mastery|memory|availability|unlock|grant|milestone/;
    const before = await client.getProject(projectId);
    const eventsBefore = (await client.getProjectEventHistory(projectId)).events.filter((event) => pedagogical.test(event.type)).length;

    await say(client, projectId, sessionId, 'Rileggi tutto', [
      { name: 'list_sessions', args: {} },
      { name: 'search_history', args: { query: ACCEPTANCE_MARKER } },
      { name: 'read_history', args: { sessionId } },
    ]);

    const after = await client.getProject(projectId);
    expect((await client.getProjectEventHistory(projectId)).events.filter((event) => pedagogical.test(event.type)).length).toBe(eventsBefore);
    expect(after.learning).toEqual(before.learning);
    expect(after.memory).toEqual(before.memory);
    expect(after.exercises).toEqual(before.exercises);
    expect(after.focus).toEqual(before.focus);
  }, 300_000);

  it('searches by relevance with a configured default, a ~300-character excerpt and day filters', async () => {
    const { projectId, sessionId } = await plain(client, 'Ricerca');
    await say(client, projectId, sessionId, 'La gatta dorme sul tetto');
    now = new Date(now.getTime() + 2 * DAY);
    await environment.restart();
    client = connect(cookies.get(client)!);
    await say(client, projectId, sessionId, 'gatta gatta gatta gatta gatta, solo gatta');
    await say(client, projectId, sessionId, `${'parola '.repeat(60)}gatta${' coda'.repeat(80)}`);

    const found = await consult(client, projectId, sessionId, { name: 'search_history', args: { query: 'gatta' } });
    // The configured default of 2 applies; the heavier repetition ranks first.
    expect(found.results).toHaveLength(2);
    expect(found.results![0]!.excerpt).toBe('gatta gatta gatta gatta gatta, solo gatta');
    expect(found.results![0]).toMatchObject({ sessionId, projectId, nodeId: 'node-a', author: 'learner' });
    expect(found.results![0]!.seq).toBeGreaterThan(0);
    const all = await consult(client, projectId, sessionId, { name: 'search_history', args: { query: 'gatta', limit: 10 } });
    expect(all.results).toHaveLength(3);
    const long = all.results!.find((hit) => hit.excerpt.includes('parola'))!;
    expect(long.excerpt.length).toBeGreaterThanOrEqual(280);
    expect(long.excerpt.length).toBeLessThanOrEqual(302);
    expect(long.excerpt).toContain('gatta');
    expect((await consult(client, projectId, sessionId, { name: 'search_history', args: { query: 'gatta', limit: 1 } })).results).toHaveLength(1);

    // The first message is two days older than the others; a plain day includes the whole day when used as the upper bound.
    const oldDay = new Date(now.getTime() - 2 * DAY).toISOString().slice(0, 10);
    const newDay = now.toISOString().slice(0, 10);
    const before = await consult(client, projectId, sessionId, { name: 'search_history', args: { query: 'gatta', limit: 10, to: oldDay } });
    expect(before.results!.map((hit) => hit.excerpt)).toEqual(['La gatta dorme sul tetto']);
    const after = await consult(client, projectId, sessionId, { name: 'search_history', args: { query: 'gatta', limit: 10, from: newDay } });
    expect(after.results).toHaveLength(2);
    expect(after.results!.every((hit) => hit.at !== null && hit.at >= `${newDay}T00:00:00.000Z`)).toBe(true);
    expect((await consult(client, projectId, sessionId, { name: 'search_history', args: { query: 'gatta', from: '2026-13-45' } })).error).toMatch(/Data non valida/);
    expect((await consult(client, projectId, sessionId, { name: 'search_history', args: { query: 'zebraassente' } })).results).toEqual([]);
  }, 300_000);

  it('reads a session around a cursor: the latest page by default, then earlier and later pages that rebuild the log', async () => {
    const { projectId, sessionId } = await plain(client, 'Lettura a pagine');
    for (const text of ['uno', 'due', 'tre', 'quattro']) await say(client, projectId, sessionId, `Messaggio ${text}`);
    const everything = await consult(client, projectId, sessionId, { name: 'read_history', args: { sessionId, limit: 100 } });
    const log = everything.items!;
    expect(log.map((item) => item.text)).toEqual(expect.arrayContaining(['Messaggio uno', 'Messaggio quattro', 'Cosa ricordi?']));
    expect(log.length).toBeGreaterThanOrEqual(9);
    expect(log.map((item) => item.seq)).toEqual([...log.map((item) => item.seq)].sort((first, second) => first - second));
    expect(everything.earlier).toBeUndefined();
    expect(everything.later).toBeUndefined();

    // Without a cursor, the latest `readDefault` (4) entries.
    const latest = await consult(client, projectId, sessionId, { name: 'read_history', args: { sessionId } });
    expect(latest.items).toHaveLength(4);
    expect(latest.later).toBeUndefined();
    const read = (call: object) => consult(client, projectId, sessionId, { name: 'read_history', args: { sessionId, ...call } });
    // The reads themselves added entries to the log: compare each page with the same slice of a fresh full read.
    const full = (await consult(client, projectId, sessionId, { name: 'read_history', args: { sessionId, limit: 100 } })).items!;
    const seqs = full.map((item) => item.seq);
    const middle = seqs[4]!;
    const older = await read({ before: middle, limit: 3 });
    expect(older.items!.map((item) => item.seq)).toEqual(seqs.slice(1, 4));
    expect(older.earlier).toBe(seqs[1]);
    expect(older.later).toBe(seqs[3]);
    const newer = await read({ after: middle, limit: 3 });
    expect(newer.items!.map((item) => item.seq)).toEqual(seqs.slice(5, 8));
    expect(newer.earlier).toBe(seqs[5]);
    expect(newer.later).toBe(seqs[7]);
    const start = await read({ before: seqs[2]!, limit: 5 });
    expect(start.items!.map((item) => item.seq)).toEqual(seqs.slice(0, 2));
    expect(start.earlier).toBeUndefined();
  }, 300_000);

  it('lists recent sessions with metadata and the continuity recap, newest first, with a configured default', async () => {
    const { id, sessionId } = await roadmapProject('Elenco sessioni');
    await say(client, id, sessionId, 'Parliamo di join');
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery' });
    await eventually(async () => (await database.pool.query("SELECT 1 FROM context_summaries WHERE session_id=$1 AND kind='continuity' AND invalidated_at IS NULL", [sessionId])).rowCount, (count) => count === 1, 'No continuity summary.');
    const listed = (await consult(client, id, (await client.getProject(id)).focus.activeSessionId!, { name: 'list_sessions', args: {} })).sessions!;
    expect(listed).toHaveLength(2);
    expect(listed[0]).toMatchObject({ nodeId: 'subquery', active: true, endedAt: null, project: 'Elenco sessioni' });
    const older = listed.find((entry) => entry.sessionId === sessionId)!;
    expect(older).toMatchObject({ nodeId: 'joins', active: false, messages: 2 });
    expect(older.endedAt).not.toBeNull();
    expect(older.recap).toContain(CONTINUITY_MARKER);
    expect(older.recap).not.toContain('Allegati citati');
    const limited = (await consult(client, id, (await client.getProject(id)).focus.activeSessionId!, { name: 'list_sessions', args: { limit: 1 } })).sessions!;
    expect(limited).toHaveLength(1);
  }, 400_000);

  it('reaches only what is authorized: other accounts, archived and excluded projects are unreachable by scope or ID, the project itself is not', async () => {
    const mine = await plain(client, 'Il mio');
    const excluded = await plain(client, 'Escluso');
    const archived = await plain(client, 'Archiviato');
    await say(client, excluded.projectId, excluded.sessionId, `Appunto escluso ${MARKER}`);
    await say(client, archived.projectId, archived.sessionId, `Appunto archiviato ${MARKER}`);

    const open = await consult(client, mine.projectId, mine.sessionId, { name: 'search_history', args: { query: 'ricordoCondiviso', scope: 'all', limit: 10 } });
    expect(open.results!.map((hit) => hit.projectId).sort()).toEqual([archived.projectId, excluded.projectId].sort());

    await client.setSearchExclusion(excluded.projectId, { commandId: newCommandId(), excludeFromOtherProjectsSearch: true });
    await client.archiveProject(archived.projectId, { commandId: newCommandId() });
    const search = async (scope: string) => consult(client, mine.projectId, mine.sessionId, { name: 'search_history', args: { query: 'ricordoCondiviso', scope, limit: 10 } });
    expect((await search('all')).results).toEqual([]);
    expect((await search(excluded.projectId)).error).toBe('Progetto non disponibile.');
    expect((await search(archived.projectId)).error).toBe('Progetto non disponibile.');
    const sessions = (await consult(client, mine.projectId, mine.sessionId, { name: 'list_sessions', args: { scope: 'all', limit: 50 } })).sessions!;
    expect(sessions.map((entry) => entry.projectId)).not.toContain(excluded.projectId);
    expect(sessions.map((entry) => entry.projectId)).not.toContain(archived.projectId);
    expect((await consult(client, mine.projectId, mine.sessionId, { name: 'read_history', args: { sessionId: excluded.sessionId } })).error).toBe('Sessione non disponibile.');
    expect((await consult(client, mine.projectId, mine.sessionId, { name: 'read_history', args: { sessionId: archived.sessionId } })).error).toBe('Sessione non disponibile.');
    expect((await consult(client, mine.projectId, mine.sessionId, { name: 'read_history', args: { sessionId: crypto.randomUUID() } })).error).toBe('Sessione non disponibile.');
    expect((await search('tutti')).error).toMatch(/Ambito non valido/);

    // The excluded project reads itself, by scope and by ID.
    const own = await consult(client, excluded.projectId, excluded.sessionId, { name: 'search_history', args: { query: 'ricordoCondiviso', scope: excluded.projectId } });
    expect(own.results).toHaveLength(1);
    expect((await consult(client, excluded.projectId, excluded.sessionId, { name: 'read_history', args: { sessionId: excluded.sessionId, limit: 100 } })).items!.some((item) => item.text?.includes(MARKER))).toBe(true);

    // Another account never reaches this account's history, with the very IDs, even with «all».
    const created = await client.createAccount({ email: 't17-other@example.test', password: 'a-long-t17-other-password', birthYear: 1995 });
    const login = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: created.email, password: 'a-long-t17-other-password' }) });
    const stranger = connect(login.headers.get('set-cookie')?.split(';', 1)[0] ?? '');
    await acknowledgeDisclosures(stranger);
    const theirs = await plain(stranger, 'Di un altro');
    await say(stranger, theirs.projectId, theirs.sessionId, 'Qualcosa di privato');
    const crossAccount = await say(stranger, theirs.projectId, theirs.sessionId, 'Cerca', [
      { name: 'search_history', args: { query: 'ricordoCondiviso', scope: 'all', limit: 10 } },
      { name: 'list_sessions', args: { scope: 'all', limit: 50 } },
      { name: 'read_history', args: { sessionId: mine.sessionId } },
      { name: 'search_history', args: { query: 'ricordoCondiviso', scope: mine.projectId } },
    ]);
    expect(crossAccount[0]!.results).toEqual([]);
    expect(crossAccount[1]!.sessions!.map((entry) => entry.projectId)).toEqual([theirs.projectId]);
    expect(crossAccount[2]!.error).toBe('Sessione non disponibile.');
    expect(crossAccount[3]!.error).toBe('Progetto non disponibile.');
  }, 400_000);

  it('shows other projects only placeholders for attachments and source reads, and the project itself their names', async () => {
    const source = await plain(client, 'Con allegato');
    await say(client, source.projectId, source.sessionId, 'Ecco le mie note', [{ name: 'read_file', args: { path: 'allegati/note.txt' } }], {
      attachments: [{ name: 'note.txt', contentBase64: Buffer.from(`${ATTACHMENT_TEXT} da non diffondere`).toString('base64') }],
    });
    const other = await plain(client, 'Altro progetto');
    const foreign = await consult(client, other.projectId, other.sessionId, { name: 'read_history', args: { sessionId: source.sessionId, limit: 100 } });
    const serialized = JSON.stringify(foreign);
    const sent = foreign.items!.find((item) => item.text === 'Ecco le mie note')!;
    expect(sent.attachments).toEqual(['[fonte del progetto «Con allegato» (nodo node-a): allegato]']);
    expect(foreign.items!.some((item) => item.sourcesRead?.includes('[fonte del progetto «Con allegato» (nodo node-a): allegato]'))).toBe(true);
    expect(serialized).not.toContain('note.txt');
    expect(serialized).not.toContain(ATTACHMENT_TEXT);
    expect(serialized).not.toContain('repository:');

    const own = await consult(client, source.projectId, source.sessionId, { name: 'read_history', args: { sessionId: source.sessionId, limit: 100 } });
    expect(own.items!.find((item) => item.text === 'Ecco le mie note')!.attachments).toEqual(['[allegato: note.txt]']);
    expect(own.items!.some((item) => item.sourcesRead?.includes('repository:allegati/note.txt'))).toBe(true);
    expect(JSON.stringify(own)).not.toContain(ATTACHMENT_TEXT);
    // What the learner sees while the Tutor reads: the source of the reading, not a result.
    const reads = await database.pool.query<{ read_sources: string[] }>("SELECT read_sources FROM tutor_turns WHERE session_id=$1 AND read_sources <> '[]'::jsonb", [other.sessionId]);
    expect(reads.rows.flatMap((row) => row.read_sources)).toEqual(['storico:il progetto «Con allegato»']);
  }, 300_000);

  it('passes the outcome the learner was shown across projects, never the solution or the reserved criteria', async () => {
    const { id, sessionId } = await roadmapProject('Con esito');
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    const exercise = (await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'Exercise missing.')).exercises![0]!;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.phase === 'evaluated', 'Outcome missing.');
    await eventually(async () => (await client.getProject(id)).conversation!, (conversation) => conversation.status === 'idle' && conversation.entries.filter((entry) => entry.author === 'tutor').length >= 2, 'The return turn did not settle.');

    const other = await plain(client, 'Dove lo racconto');
    const read = await consult(client, other.projectId, other.sessionId, { name: 'read_history', args: { sessionId, limit: 100 } });
    const outcome = read.items!.find((item) => item.kind === 'outcome')!;
    expect(outcome).toMatchObject({ targetId: 't1', level: 1, result: 'Corretta' });
    const serialized = JSON.stringify(read);
    for (const secret of ['LEFT JOIN', 'INNER JOIN', 'Quale join conserva', 'criteri', 'correct', 'solution', 'rispostaDiRiferimento']) expect(serialized).not.toContain(secret);

    // The outcome is part of the log being paged: pages of one entry, in either direction, show it exactly once, in its place.
    const whole = read.items!.map((item) => `${item.kind}:${item.seq}`);
    const pageOf = (call: object) => consult(client, other.projectId, other.sessionId, { name: 'read_history', args: { sessionId, limit: 1, ...call } });
    const backwards: string[] = [];
    let page = await pageOf({});
    for (;;) {
      backwards.unshift(...page.items!.map((item) => `${item.kind}:${item.seq}`));
      if (page.earlier === undefined) break;
      page = await pageOf({ before: page.earlier });
    }
    expect(backwards).toEqual(whole);
    const forwards: string[] = [];
    page = await pageOf({ after: 0 });
    for (;;) {
      forwards.push(...page.items!.map((item) => `${item.kind}:${item.seq}`));
      if (page.later === undefined) break;
      page = await pageOf({ after: page.later });
    }
    expect(forwards).toEqual(whole);
    expect(forwards.filter((item) => item.startsWith('outcome:'))).toHaveLength(1);
  }, 400_000);

  it('reads the evaluated pretest questions of the project, which no session log holds', async () => {
    let question: { exerciseId: string; prompt: string; outcome: string } | undefined;
    const { id, sessionId } = await roadmapProject('Con pretest', async (projectId) => {
      await eventually(() => client.getProject(projectId), (snapshot) => snapshot.pretest?.status === 'offered', 'Pretest was not offered.');
      await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' });
      const exerciseId = (await eventually(() => client.getProject(projectId), (snapshot) => Boolean(snapshot.pretest?.currentExerciseId), 'Pretest question missing.')).pretest!.currentExerciseId!;
      const shown = await client.getExercise(projectId, exerciseId);
      if (shown.item?.type !== 'open_short') throw new Error('The pretest item is expected to be an open short question.');
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: 'Spariscono.' } } });
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Pretest answer was not evaluated.');
      if (evaluated.phase !== 'evaluated') throw new Error('unreachable');
      question = { exerciseId, prompt: shown.item.prompt, outcome: evaluated.evidence.outcome };
      await client.stopPretest(projectId, { commandId: newCommandId() });
    });
    // The session log never holds the pretest: it has no session.
    const log = await consult(client, id, sessionId, { name: 'read_history', args: { sessionId, limit: 100 } });
    expect(log.items!.some((item) => item.kind === 'outcome')).toBe(false);
    const read = await consult(client, id, sessionId, { name: 'read_pretest', args: {} });
    expect(read.questions).toHaveLength(1);
    const conceptId = read.questions![0]!.targetId === 't1' ? 'joins' : 'subquery';
    expect(read.questions![0]).toMatchObject({ exerciseId: question!.exerciseId, conceptId, outcome: question!.outcome, item: { prompt: question!.prompt }, answer: { response: { type: 'open_short' } } });
  }, 400_000);

  it('pages the log of a long session by cursor, and the Tutor still receives all of it', async () => {
    const { projectId, sessionId } = await plain(client, 'Sessione lunga');
    await say(client, projectId, sessionId, 'Messaggio iniziale-unico');
    for (let number = 1; number < 26; number += 1) await say(client, projectId, sessionId, `Messaggio ${number}`);
    // 26 messages and 26 answers: 52 entries, 50 in the snapshot.
    const snapshot = (await client.getProject(projectId)).conversation!;
    expect(snapshot.entries).toHaveLength(50);
    expect(snapshot.entries.at(-1)!.text).toBe('Cosa ricordi?');
    expect(snapshot.olderCursor).toBe(snapshot.entries[0]!.seq);
    expect(snapshot.entries.map((entry) => entry.seq)).toEqual([...snapshot.entries.map((entry) => entry.seq)].sort((first, second) => first - second));
    // The event stream carries the same latest page.
    const events = (await client.getProjectEventHistory(projectId, undefined, 100)).events.filter((event) => event.type === 'conversation_updated');
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) expect((event.data as { entries: unknown[] }).entries.length).toBeLessThanOrEqual(50);

    const first = await client.getConversationPage(projectId, { sessionId, before: snapshot.olderCursor!, limit: 1 });
    expect(first.entries).toHaveLength(1);
    expect(first.entries[0]!.seq).toBeLessThan(snapshot.olderCursor!);
    expect(first.olderCursor).toBe(first.entries[0]!.seq);
    const last = await client.getConversationPage(projectId, { sessionId, before: first.olderCursor!, limit: 5 });
    expect(last.entries).toHaveLength(1);
    expect(last.entries[0]!.text).toBe('Messaggio iniziale-unico');
    expect(last.olderCursor).toBeUndefined();
    const everything = [...last.entries, ...first.entries, ...snapshot.entries];
    expect(everything).toHaveLength(52);
    expect(new Set(everything.map((entry) => entry.entryId)).size).toBe(52);

    // The Tutor's context is built from the whole log, not from the page the learner sees.
    expect(contextEntries(tutorRequests.at(-1)!).some((entry) => entry.text === 'Messaggio iniziale-unico')).toBe(true);

    // Only the owner reads it, and the cursor must be a number.
    const created = await client.createAccount({ email: 't17-pages@example.test', password: 'a-long-t17-pages-password', birthYear: 1993 });
    const login = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: created.email, password: 'a-long-t17-pages-password' }) });
    const route = `${environment.baseUrl}/api/projects/${projectId}/conversation?sessionId=${sessionId}&before=${snapshot.olderCursor}`;
    expect((await fetch(route, { headers: { cookie: login.headers.get('set-cookie')?.split(';', 1)[0] ?? '' } })).status).toBe(404);
    expect((await fetch(route)).status).toBe(401);
    expect((await fetch(`${environment.baseUrl}/api/projects/${projectId}/conversation?sessionId=${sessionId}&before=abc`, { headers: { cookie: cookies.get(client)! } })).status).toBe(400);
  }, 400_000);

  it('marks a question open once the conversation goes past it, and «Rispondi» links the answer to it only while it is open', async () => {
    const { id, sessionId } = await roadmapProject('Domande aperte');
    await say(client, id, sessionId, 'Parliamo di join');
    const entries = async () => (await client.getProject(id)).conversation!.entries;
    const question = (await entries()).find((entry) => entry.action === 'ask')!;
    // The question the learner is expected to answer next is the current turn, not an open question.
    expect(question.open).toBeUndefined();

    // Leaving the node and coming back resumes the session: the question was never answered.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery' });
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'joins', sessionId });
    await expect.poll(async () => (await entries()).find((entry) => entry.entryId === question.entryId)?.open).toBe(true);
    expect((await entries()).filter((entry) => entry.open)).toHaveLength(1);
    // The resumption starts a Tutor turn of its own, asynchronous: the answer is sent once that turn has asked its question and the conversation is idle (in one snapshot),
    // so that it comes after it and not between the resumption and its question.
    await expect.poll(async () => {
      const conversation = (await client.getProject(id)).conversation!;
      return { resumed: conversation.entries.some((entry) => entry.action === 'ask' && entry.seq > question.seq), status: conversation.status };
    }, { timeout: 60_000 }).toEqual({ resumed: true, status: 'idle' });

    await say(client, id, sessionId, 'Rispondo adesso', [], { replyToEntryId: question.entryId });
    const answer = (await entries()).find((entry) => entry.text === 'Rispondo adesso')!;
    expect(answer.replyToEntryId).toBe(question.entryId);
    // The question the resumption itself asked was gone past by this answer: it is the one that is open now, and the answered one is not.
    const stillOpen = (await entries()).filter((entry) => entry.open);
    expect(stillOpen).toHaveLength(1);
    expect(stillOpen[0]!.seq).toBeGreaterThan(question.seq);
    expect(stillOpen[0]!.seq).toBeLessThan(answer.seq);
    // The Tutor sees the link.
    expect(contextEntries(tutorRequests.at(-1)!).find((entry) => entry.text === 'Rispondo adesso')?.replyToEntryId).toBe(question.entryId);

    // The same question cannot be answered twice, and neither can the one still being asked, a learner message or a stranger.
    const rejected = async (replyToEntryId: string) => client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 3, text: 'Ancora', replyToEntryId }).then(() => 'accepted', (error: unknown) => (error as { code?: string }).code);
    const current = (await entries()).filter((entry) => entry.action === 'ask').at(-1)!;
    expect(current.entryId).not.toBe(question.entryId);
    expect(await rejected(question.entryId)).toBe('conflict');
    expect(await rejected(current.entryId)).toBe('conflict');
    expect(await rejected(answer.entryId)).toBe('conflict');
    expect(await rejected(crypto.randomUUID())).toBe('conflict');
  }, 400_000);

  it('counts every history read in the turn cap, and a refused call is not executed', async () => {
    const { projectId, sessionId } = await plain(client, 'Tetto');
    const first = tutorRequests.length;
    const calls: Call[] = Array.from({ length: 6 }, () => ({ name: 'list_sessions', args: {} }));
    tutorScript.push(...calls);
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Leggi molto' });
    await expect.poll(() => tutorRequests.length - first, { timeout: 60_000 }).toBe(calls.length + 1);
    expect(tutorRequests[first + 6]).toContain('Hai già fatto 5 letture');
    await expect.poll(async () => (await client.getProject(projectId)).conversation!.status, { timeout: 60_000 }).toBe('idle');
    const turn = await database.pool.query<{ read_sources: string[] }>('SELECT read_sources FROM tutor_turns WHERE session_id=$1', [sessionId]);
    expect(turn.rows[0]!.read_sources).toHaveLength(5);
  }, 300_000);

  it('leaves no copy of an erased session: not searchable, and the results other turns received are not kept', async () => {
    const source = await plain(client, 'Da cancellare');
    await say(client, source.projectId, source.sessionId, `Dato personale ${MARKER}`);
    const reader = await plain(client, 'Lettore');
    const [found] = await say(client, reader.projectId, reader.sessionId, 'Cerca e leggi', [
      { name: 'search_history', args: { query: 'ricordoCondiviso', scope: 'all', limit: 10 } },
      { name: 'read_history', args: { sessionId: source.sessionId } },
    ]);
    expect(found!.results!.some((hit) => hit.sessionId === source.sessionId)).toBe(true);
    // What the tools returned is not kept for reuse: no retry or later attempt of the turn can bring it back.
    const kept = await database.pool.query<{ confirmed_reads: unknown[] }>('SELECT confirmed_reads FROM tutor_turns WHERE session_id=$1', [reader.sessionId]);
    expect(JSON.stringify(kept.rows)).not.toContain(MARKER);

    expect(await environment.runCli(['erase', '--session', source.sessionId])).toBe('Session erased.');
    const again = await consult(client, reader.projectId, reader.sessionId, { name: 'search_history', args: { query: 'ricordoCondiviso', scope: 'all', limit: 10 } });
    expect(again.results!.some((hit) => hit.sessionId === source.sessionId)).toBe(false);
    const copies = await database.pool.query('SELECT 1 FROM tutor_turns WHERE confirmed_reads::text LIKE $1', [`%${MARKER}%`]);
    // Only the new search's own result may hold the marker: that result no longer finds the erased text.
    expect(copies.rowCount).toBe(0);
    // The reading was announced by the project it read; that label goes too.
    const labels = await database.pool.query("SELECT 1 FROM tutor_turns WHERE project_id=$1 AND read_sources::text LIKE '%Da cancellare%'", [reader.projectId]);
    expect(labels.rowCount).toBe(0);
  }, 300_000);

  const invalidAsk: Call = { name: 'ask', args: { conceptId: 'inesistente', intent: 'Verificare', presentation: { message: 'Quale?' }, response: { kind: 'free_text' } } };

  it('does not bring back a copy an erasure removed while the turn that made it is still running', async () => {
    const source = await plain(client, 'Sorgente corsa');
    await say(client, source.projectId, source.sessionId, `Appunto di corsa ${MARKER}`);
    const reader = await plain(client, 'Lettore corsa');
    const held = holdAt(tutorRequests.length + 2);
    const sending = say(client, reader.projectId, reader.sessionId, 'Leggi due volte', [{ name: 'read_history', args: { sessionId: source.sessionId } }, { name: 'list_sessions', args: {} }]);
    await held.arrived;
    expect(await environment.runCli(['erase', '--session', source.sessionId])).toBe('Session erased.');
    held.release();
    await sending;
    // The turn went on to read again: its next write must not carry the erased result back.
    const kept = await database.pool.query('SELECT 1 FROM tutor_turns WHERE project_id=$1 AND confirmed_reads::text LIKE $2', [reader.projectId, `%${MARKER}%`]);
    expect(kept.rowCount).toBe(0);
  }, 300_000);

  it('does not reuse, on a retry, what a history read showed from a project that has since been excluded or archived', async () => {
    const excluded = await plain(client, 'Sorgente da escludere');
    const archived = await plain(client, 'Sorgente da archiviare');
    await say(client, excluded.projectId, excluded.sessionId, 'Appunto escluso retryEsclusoMarker');
    await say(client, archived.projectId, archived.sessionId, 'Appunto archiviato retryArchiviatoMarker');
    const reader = await plain(client, 'Lettore riprova');
    const failing = tutorRequests.length;
    tutorScript.push({ name: 'read_history', args: { sessionId: excluded.sessionId } }, { name: 'read_history', args: { sessionId: archived.sessionId } }, ...Array.from({ length: 8 }, () => invalidAsk));
    const snapshot = await client.getProject(reader.projectId);
    await client.sendTutorMessage(reader.projectId, { commandId: newCommandId(), sessionId: reader.sessionId, expectedActivationVersion: snapshot.focus.activationVersion, text: 'Leggi e sbaglia' });
    await expect.poll(async () => (await client.getProject(reader.projectId)).conversation!.status, { timeout: 90_000 }).toBe('failed');
    tutorScript.length = 0;
    expect(tutorRequests.slice(failing).some((body) => body.includes('retryEsclusoMarker'))).toBe(true);
    await client.setSearchExclusion(excluded.projectId, { commandId: newCommandId(), excludeFromOtherProjectsSearch: true });
    await client.archiveProject(archived.projectId, { commandId: newCommandId() });
    const retried = tutorRequests.length;
    await client.retryTutor(reader.projectId, { commandId: newCommandId(), sessionId: reader.sessionId, expectedActivationVersion: (await client.getProject(reader.projectId)).focus.activationVersion });
    await expect.poll(async () => (await client.getProject(reader.projectId)).conversation!.status, { timeout: 60_000 }).toBe('idle');
    const after = tutorRequests.slice(retried);
    expect(after.length).toBeGreaterThan(0);
    for (const request of after) { expect(request).not.toContain('retryEsclusoMarker'); expect(request).not.toContain('retryArchiviatoMarker'); }
  }, 400_000);

  it('removes the name of an erased project from the events that announced its reading', async () => {
    const source = await plain(client, 'Titolo univoco etichetta');
    await say(client, source.projectId, source.sessionId, 'Qualcosa da leggere');
    const reader = await plain(client, 'Lettore etichetta');
    await say(client, reader.projectId, reader.sessionId, 'Leggi', [{ name: 'read_history', args: { sessionId: source.sessionId } }]);
    const before = await database.pool.query('SELECT 1 FROM project_events WHERE project_id=$1 AND data::text LIKE $2', [reader.projectId, '%Titolo univoco etichetta%']);
    expect(before.rowCount).toBeGreaterThan(0);
    expect(await environment.runCli(['erase', '--project', source.projectId])).toBe('Project erased.');
    const events = await database.pool.query('SELECT 1 FROM project_events WHERE project_id=$1 AND data::text LIKE $2', [reader.projectId, '%Titolo univoco etichetta%']);
    expect(events.rowCount).toBe(0);
  }, 300_000);

  it('keeps in another project a legitimate option that starts with «storico:» when a project is erased', async () => {
    const source = await plain(client, 'Sorgente opzione');
    await say(client, source.projectId, source.sessionId, 'Qualcosa da leggere');
    const other = await plain(client, 'Progetto opzione');
    const option = 'storico: prima versione';
    tutorScript.push({ name: 'ask', args: { conceptId: 'node-a', intent: 'Verificare', presentation: { message: 'Quale versione?' }, response: { kind: 'choice', options: [option, 'versione corrente'] } } });
    await say(client, other.projectId, other.sessionId, 'Che versione uso?');
    const carrying = () => database.pool.query('SELECT 1 FROM project_events WHERE project_id=$1 AND data::text LIKE $2', [other.projectId, `%${option}%`]);
    expect((await carrying()).rowCount).toBeGreaterThan(0);
    expect(await environment.runCli(['erase', '--project', source.projectId])).toBe('Project erased.');
    const events = await database.pool.query<{ data: unknown }>('SELECT data FROM project_events WHERE project_id=$1 AND data::text LIKE $2', [other.projectId, `%${option}%`]);
    expect(events.rowCount).toBeGreaterThan(0);
    for (const row of events.rows) expect(JSON.stringify(row.data)).toContain(`"${option}","versione corrente"`);
  }, 300_000);

  it('cleans from the turns of the account the history results that an earlier version kept in confirmed_reads', async () => {
    const copied = 'risultatoCopiatoVecchio_7c1d';
    const source = await plain(client, 'Sorgente copie vecchie');
    await say(client, source.projectId, source.sessionId, `Appunto ${copied}`);
    const reader = await plain(client, 'Lettore copie vecchie');
    await say(client, reader.projectId, reader.sessionId, 'Ciao');
    const turn = await database.pool.query<{ id: string }>('SELECT id FROM tutor_turns WHERE project_id=$1 ORDER BY started_at DESC LIMIT 1', [reader.projectId]);
    // The shape the first version wrote: the result of a history reading, marked `history`, next to an ordinary read of a node.
    await database.pool.query('UPDATE tutor_turns SET confirmed_reads=$2::jsonb WHERE id=$1', [turn.rows[0]!.id, JSON.stringify([
      { history: true, conceptId: 'storico:i messaggi passati', result: { items: [{ text: `Appunto ${copied}` }] } },
      { conceptId: 'node-a', result: { note: 'letturaDelNodo' } },
    ])]);
    expect(await environment.runCli(['erase', '--session', source.sessionId])).toBe('Session erased.');
    const kept = await database.pool.query<{ confirmed_reads: unknown[] }>('SELECT confirmed_reads FROM tutor_turns WHERE id=$1', [turn.rows[0]!.id]);
    expect(JSON.stringify(kept.rows[0]!.confirmed_reads)).not.toContain(copied);
    expect(JSON.stringify(kept.rows[0]!.confirmed_reads)).toContain('letturaDelNodo');
  }, 300_000);

  it('keeps the cumulative cap of reads across the automatic retry after a provider error', async () => {
    const source = await plain(client, 'Sorgente tetto');
    await say(client, source.projectId, source.sessionId, 'Qualcosa');
    const reader = await plain(client, 'Lettore tetto');
    const list: Call = { name: 'list_sessions', args: {} };
    const first = tutorRequests.length;
    // Four readings, a provider failure, then two more attempts to read: the cap is five readings for the whole turn.
    tutorScript.push(list, list, list, list, { name: 'provider_error', args: {} }, list, list);
    const snapshot = await client.getProject(reader.projectId);
    await client.sendTutorMessage(reader.projectId, { commandId: newCommandId(), sessionId: reader.sessionId, expectedActivationVersion: snapshot.focus.activationVersion, text: 'Leggi molto' });
    await expect.poll(async () => (await client.getProject(reader.projectId)).conversation!.status, { timeout: 120_000 }).toBe('idle');
    await expect.poll(async () => (await client.getProject(reader.projectId)).conversation!.entries.at(-1)?.author, { timeout: 60_000 }).toBe('tutor');
    expect(tutorRequests.length - first).toBe(8);
    const reads = await database.pool.query<{ count: number }>('SELECT jsonb_array_length(read_sources) AS count FROM tutor_turns WHERE project_id=$1', [reader.projectId]);
    expect(reads.rows.map((row) => row.count)).toEqual([5]);
  }, 300_000);

  it('does not name a project the learner cannot reach, not even in the label of a refused reading', async () => {
    const excluded = await plain(client, 'Titolo escluso univoco');
    const archived = await plain(client, 'Titolo archiviato univoco');
    await say(client, excluded.projectId, excluded.sessionId, 'Appunto');
    await say(client, archived.projectId, archived.sessionId, 'Appunto');
    await client.setSearchExclusion(excluded.projectId, { commandId: newCommandId(), excludeFromOtherProjectsSearch: true });
    await client.archiveProject(archived.projectId, { commandId: newCommandId() });
    const reader = await plain(client, 'Lettore rifiuti');
    const results = await say(client, reader.projectId, reader.sessionId, 'Prova', [{ name: 'read_history', args: { sessionId: excluded.sessionId } }, { name: 'read_history', args: { sessionId: archived.sessionId } }]);
    expect(results.map((result) => result.error)).toEqual(['Sessione non disponibile.', 'Sessione non disponibile.']);
    const sources = await database.pool.query<{ read_sources: string[] }>('SELECT read_sources FROM tutor_turns WHERE project_id=$1', [reader.projectId]);
    expect(JSON.stringify(sources.rows)).not.toContain('univoco');
    const events = await database.pool.query('SELECT 1 FROM project_events WHERE project_id=$1 AND data::text LIKE $2', [reader.projectId, '%univoco%']);
    expect(events.rowCount).toBe(0);
  }, 300_000);
});

/** A project with a roadmap of two nodes, a pool item for «joins» and an active session on it; `beforeStudy` runs before that session starts. */
async function roadmapProject(topic: string, beforeStudy?: (projectId: string) => Promise<void>): Promise<{ id: string; sessionId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join e subquery', expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
  await beforeStudy?.(id);
  const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  return { id, sessionId: activation.refs.sessionId! };
}
