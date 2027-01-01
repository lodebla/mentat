// T12 public API: compaction and the chat summary for generators, with a controlled provider. The log and the public API never
// carry a summary; sources, covered sequence and attachment dependencies are recorded; failures lose nothing; erasure removes them.
// The second block drives `ensureSummary` (the function the Tutor turn and the exercise preparation call) directly against the
// same database and provider, with deterministic interleavings.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CredentialVault } from '../packages/secrets/src/vault';
import { createDatabase, endLearningSession, invalidateSummariesForAttachments, readSummarySources, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import { ensureSummary, settleContinuity, type SummaryResult } from '../apps/worker/src/context-summaries';

type Role = 'roadmap' | 'generator' | 'solver' | 'tutor' | 'summary';
const requests: Record<Role, string[]> = { roadmap: [], generator: [], solver: [], tutor: [], summary: [] };
/** Fault restricted to requests of the chosen kind and project. */
let summaryFault: { mode: 'fail' | 'invalid'; marker: string; kind?: 'continuity' } | undefined;
/** While set, the next matching request is held until the test releases it. */
let hold: { kind?: 'continuity'; arrived: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | null = null;
let summaryCount = 0;
const ATTACHMENT_SECRET = 'CONTENUTO-RISERVATO-DEL-FILE';
const performanceId = crypto.randomUUID();

let environment: TestEnvironment;
let provider: Server;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

interface ChatMessage { role: string; content: string | { text?: string }[] }
const userText = (body: string): string => {
  const parsed: { messages: ChatMessage[] } = JSON.parse(body);
  const content = parsed.messages.findLast((message) => message.role === 'user')?.content ?? '';
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
};

interface SummaryInput { kind: string; previousSummary?: string; entries: { seq: number; author: string; text: string; attachments?: (string | { attachmentId: string; name: string })[] }[] }
const summaryInput = (body: string): SummaryInput => JSON.parse(/<dati_non_attendibili>([\s\S]*)<\/dati_non_attendibili>/.exec(userText(body))![1]!);

const baseItem = {
  knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe di sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
  artifacts: [], estimatedDurationSeconds: 30, version: 1, status: 'draft',
};

let accountId = '';
let historyRequest: { args: { sessionId: string; before: number; limit: number }; arrived: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;

beforeAll(async () => {
  provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', async () => {
      const input: { model: Role; tools: { function: { name: string } }[] } = JSON.parse(body);
      requests[input.model].push(body);
      const faulted = input.model === 'summary' && summaryFault !== undefined && summaryInput(body).kind === (summaryFault.kind ?? 'compaction') && userText(body).includes(summaryFault.marker) ? summaryFault.mode : undefined;
      if (input.model === 'summary' && hold && summaryInput(body).kind === (hold.kind ?? 'compaction')) {
        const current = hold;
        hold = null;
        current.arrived.resolve();
        await current.release.promise;
      }
      if (faulted === 'fail') {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'summary down' } }));
        return;
      }
      let name = input.tools[0]!.function.name;
      let output: unknown;
      if (input.model === 'roadmap') output = {
        version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      };
      else if (input.model === 'generator' && name === 'submit_exercise_draft') output = { item: { ...baseItem, itemId: (JSON.parse(userText(body)) as { itemId: string }).itemId } };
      else if (input.model === 'generator') output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(userText(body)) as { draft: object }).draft };
      else if (input.model === 'solver') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      else if (faulted === 'invalid') output = { riassunto: 'campo sbagliato' };
      else if (input.model === 'summary') {
        const data = summaryInput(body);
        const cited = data.entries.flatMap((entry) => (entry.attachments ?? []).flatMap((attachment) => typeof attachment === 'string' ? [] : [attachment.attachmentId]));
        summaryCount += 1;
        // The model also names an attachment that does not exist, and adds a name of its own: neither may reach the stored text.
        const marker = body.includes('ESITO-SOLO-IN-A') ? ' ESITO-SOLO-IN-A' : '';
        output = { summary: `Sintesi n${summaryCount}${marker}`, attachments: [...cited.map((attachmentId) => ({ attachmentId, relevance: 'serve per gli esempi', name: 'nome-inventato.txt' })), { attachmentId: crypto.randomUUID(), relevance: 'inesistente' }] };
      } else if (input.model === 'tutor' && historyRequest) {
        const current = historyRequest;
        historyRequest = undefined;
        current.arrived.resolve();
        await current.release.promise;
        name = 'read_history'; output = current.args;
      } else if (requests.tutor.length % 3 === 0) {
        // The Tutor may not explain more than a few times in a row: every third answer is a question the next message replies to.
        name = 'ask'; output = { conceptId: 'joins', intent: 'Rispondere', presentation: { message: `Domanda ${requests.tutor.length}?` }, response: { kind: 'free_text' } };
      } else { name = 'explain'; output = { conceptId: 'joins', intent: 'Rispondere', presentation: { message: `Risposta ${requests.tutor.length}.` } }; }
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, compactionThresholdEntries: 6 });
  database = createDatabase(environment.databaseUrl);
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 't12-summaries@example.test', password: 'a-long-t12-summaries-password', birthYear: 1990 });
  accountId = (await database.pool.query<{ id: string }>('SELECT id FROM accounts LIMIT 1')).rows[0]!.id;
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  // `ensureSummary` reads provider credentials through a vault built from the environment's master key.
  process.env.MENTAT_MASTER_KEY_FILE = environment.masterKeyFile;
}, 180_000);

afterAll(async () => {
  await database?.pool.end();
  await environment?.close();
  if (provider?.listening) { const closed = once(provider, 'close'); provider.closeAllConnections(); provider.close(); await closed; }
}, 60_000);

async function studySession(topic: string): Promise<{ projectId: string; sessionId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 120_000 }).toBe('ready');
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(project.projectId)).roadmap?.status, { timeout: 120_000 }).toBe('proposed');
  await client.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(project.projectId)).roadmap!.version });
  // Let the background pool settle so its generator and chat-summary requests do not land in the test's counters.
  await expect.poll(async () => { const work = (await client.getProject(project.projectId)).exercisePreparations ?? []; return work.length > 0 && work.every((entry) => entry.status !== 'pending'); }, { timeout: 120_000 }).toBe(true);
  const activation = await client.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  return { projectId: project.projectId, sessionId: activation.refs.sessionId! };
}

/** Sends one learner message and waits until the Tutor reply to it is in the conversation. */
async function say(projectId: string, sessionId: string, text: string, attachments?: { name: string; contentBase64: string }[]): Promise<void> {
  const count = async () => (await client.getProject(projectId)).conversation?.entries?.length ?? 0;
  const before = await count();
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text, ...(attachments ? { attachments } : {}) });
  await expect.poll(count, { timeout: 120_000 }).toBeGreaterThanOrEqual(before + 2);
}

const file = (name: string, text: string) => ({ name, contentBase64: Buffer.from(text).toString('base64') });
const entriesOf = async (projectId: string) => (await client.getProject(projectId)).conversation?.entries ?? [];

interface SummaryRow { id: string; kind: string; session_id: string | null; first_seq: number; covered_seq: number; source_entry_ids: string[]; based_on_id: string | null; attachment_ids: string[]; text: string; invalidated_at: Date | null; invalidation_reason: string | null }
const summariesOf = async (projectId: string, kind?: string): Promise<SummaryRow[]> => (await database.pool.query<SummaryRow>(
  'SELECT id, kind, session_id, first_seq, covered_seq, source_entry_ids, based_on_id, attachment_ids, text, invalidated_at, invalidation_reason FROM context_summaries WHERE project_id=$1 AND ($2::text IS NULL OR kind=$2) ORDER BY covered_seq, created_at',
  [projectId, kind ?? null])).rows;

describe('T12 summaries across the API', () => {
  it('records sources and the covered sequence, builds each compaction on the previous one, and leaves the log and public API untouched', async () => {
    const { projectId, sessionId } = await studySession('Compaction in catena');
    for (let index = 1; index <= 6; index += 1) await say(projectId, sessionId, `Domanda catena ${index}`);
    const entries = await entriesOf(projectId);
    expect(entries).toHaveLength(12);
    // The first compaction folded the four oldest entries (the threshold is six), the second the next four, extending the first.
    const rows = await summariesOf(projectId, 'compaction');
    expect(rows).toHaveLength(2);
    const [first, second] = rows as [SummaryRow, SummaryRow];
    expect(first).toMatchObject({ session_id: sessionId, first_seq: entries[0]!.seq, covered_seq: entries[3]!.seq, based_on_id: null });
    expect(first.source_entry_ids).toEqual(entries.slice(0, 4).map((entry) => entry.entryId));
    expect(second).toMatchObject({ first_seq: entries[0]!.seq, covered_seq: entries[7]!.seq, based_on_id: first.id });
    expect(second.source_entry_ids).toEqual(entries.slice(4, 8).map((entry) => entry.entryId));
    // The second summarizer call received the first summary and only the entries it adds.
    const calls = requests.summary.filter((body) => userText(body).includes('Domanda catena')).map(summaryInput).filter((input) => input.kind === 'compaction');
    const last = calls.at(-1)!;
    expect(last.previousSummary).toBe(first.text.split('\n\n')[0]);
    expect(last.entries.map((entry) => entry.seq)).toEqual(entries.slice(4, 8).map((entry) => entry.seq));
    // The Tutor context of the sixth turn holds the latest summary and the entries after it, nothing older.
    const sixth = requests.tutor.find((body) => body.includes('Domanda catena 6'))!;
    expect(sixth).toContain(second.text.split('\n\n')[0]);
    expect(sixth).not.toContain(first.text);
    for (const index of [1, 2, 3, 4]) expect(sixth).not.toContain(`Domanda catena ${index}`);
    for (const index of [5, 6]) expect(sixth).toContain(`Domanda catena ${index}`);
    // Neither snapshot, conversation nor history ever shows a summary.
    const snapshot = await client.getProject(projectId);
    expect(JSON.stringify(snapshot)).not.toMatch(/Sintesi n\d/);
    const pages: unknown[] = [];
    for (let before: number | undefined; ;) {
      const page = await client.getProjectEventHistory(projectId, before, 100);
      pages.push(page.events);
      if (page.nextBefore === null) break;
      before = page.nextBefore;
    }
    expect(JSON.stringify(pages)).not.toMatch(/Sintesi n\d/);
    expect(entries.map((entry) => entry.text).filter((text) => text.startsWith('Domanda catena'))).toHaveLength(6);
  }, 300_000);

  it('a failed or invalid summary costs one repetition, loses no entry, keeps the full log in the context, and succeeds later', async () => {
    const { projectId, sessionId } = await studySession('Guasti del riassunto');
    const compactionCalls = () => requests.summary.filter((body) => summaryInput(body).kind === 'compaction' && userText(body).includes('Domanda guasto'));
    try {
      for (let index = 1; index <= 3; index += 1) await say(projectId, sessionId, `Domanda guasto ${index}`);
      const before = compactionCalls().length;
      summaryFault = { mode: 'fail', marker: 'Domanda guasto' };
      await say(projectId, sessionId, 'Domanda guasto 4');
      expect(compactionCalls().length - before).toBe(2);
      expect(await summariesOf(projectId, 'compaction')).toHaveLength(0);
      expect(requests.tutor.find((body) => body.includes('Domanda guasto 4'))).toContain('Domanda guasto 1');
      const attempts = await database.pool.query<{ outcome: string; failure: string | null }>("SELECT outcome, failure FROM context_summary_attempts WHERE project_id=$1 AND kind='compaction' ORDER BY started_at, attempt_number", [projectId]);
      expect(attempts.rows).toEqual([{ outcome: 'failed', failure: 'provider_error_500' }, { outcome: 'failed', failure: 'provider_error_500' }]);
      summaryFault = { mode: 'invalid', marker: 'Domanda guasto' };
      await say(projectId, sessionId, 'Domanda guasto 5');
      expect(await summariesOf(projectId, 'compaction')).toHaveLength(0);
      expect(requests.tutor.find((body) => body.includes('Domanda guasto 5'))).toContain('Domanda guasto 1');
      const invalid = await database.pool.query<{ failure: string | null }>("SELECT failure FROM context_summary_attempts WHERE project_id=$1 AND kind='compaction' AND failure='invalid_output'", [projectId]);
      expect(invalid.rowCount).toBe(2);
      // Every message and every Tutor answer is still there, and the conversation is not blocked.
      expect(await entriesOf(projectId)).toHaveLength(10);
      summaryFault = undefined;
      await say(projectId, sessionId, 'Domanda guasto 6');
      const [summary] = await summariesOf(projectId, 'compaction');
      expect(summary).toBeDefined();
      expect(requests.tutor.find((body) => body.includes('Domanda guasto 6'))).not.toContain('Domanda guasto 1');
      expect(await entriesOf(projectId)).toHaveLength(12);
    } finally { summaryFault = undefined; }
  }, 300_000);

  it('generators receive the chat summary, built incrementally and shared by their invocations, never the transcript', async () => {
    const { projectId, sessionId } = await studySession('Riassunto per i generatori');
    await say(projectId, sessionId, 'Lavoro in una cucina professionale e voglio esempi di ordini.');
    const prepare = async () => {
      const before = requests.generator.length;
      const receipt = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
      // The generator requests of this preparation carry its work ID as the item ID.
      await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.find((entry) => entry.workId === receipt.workId)?.status ?? 'pending', { timeout: 120_000 }).not.toBe('pending');
      return requests.generator.slice(before).filter((body) => body.includes(receipt.workId!) && userText(body).includes('chatSummary'));
    };
    const firstRound = await prepare();
    expect(firstRound.length).toBeGreaterThanOrEqual(1);
    for (const body of firstRound) {
      // Generators have no tool to read the conversation history.
      const sent: { tools: { function: { name: string } }[] } = JSON.parse(body);
      expect(sent.tools.map((tool) => tool.function.name).some((tool) => /session|conversation|history|messag/i.test(tool))).toBe(false);
      expect(body).not.toContain('cucina professionale');
      expect(body).toMatch(/Sintesi n\d+/);
    }
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.every((entry) => entry.status !== 'pending') ?? false, { timeout: 120_000 }).toBe(true);
    await say(projectId, sessionId, 'Preferisco confronti con il magazzino.');
    await prepare();
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.every((entry) => entry.status !== 'pending') ?? false, { timeout: 120_000 }).toBe(true);
    // One summary per new stretch of chat: the second extends the first and covers only what was added.
    const chat = await summariesOf(projectId, 'chat');
    expect(chat.length).toBeGreaterThanOrEqual(2);
    for (const [index, row] of chat.entries()) {
      expect(row.session_id).toBeNull();
      if (index > 0) {
        expect(row.based_on_id).toBe(chat[index - 1]!.id);
        expect(row.source_entry_ids.filter((id) => chat[index - 1]!.source_entry_ids.includes(id))).toEqual([]);
      }
    }
    // Reading the project by API shows none of it.
    expect(JSON.stringify(await client.getProject(projectId))).not.toMatch(/Sintesi n\d/);
    // The Tutor may use the chat summary too, next to its own conversation.
    await say(projectId, sessionId, 'Continuiamo con un altro esempio.');
    expect(requests.tutor.at(-1)).toMatch(/riassunto_chat/);

    // A project without chat gets no summary of this project's conversation: its generator requests carry its own work IDs.
    const other = await studySession('Isolato dai riassunti');
    const otherBefore = requests.generator.length;
    const otherReceipt = await client.prepareExercise(other.projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await expect.poll(async () => (await client.getProject(other.projectId)).exercisePreparations?.find((entry) => entry.workId === otherReceipt.workId)?.status ?? 'pending', { timeout: 120_000 }).not.toBe('pending');
    const otherRequests = requests.generator.slice(otherBefore).filter((body) => body.includes(otherReceipt.workId!));
    expect(otherRequests.length).toBeGreaterThan(0);
    expect(otherRequests.join('\n')).not.toMatch(/Sintesi n\d+|chatSummary|cucina professionale|magazzino/);
  }, 300_000);

  it('cites attachments by name and ID without their content, shows archived ones as placeholders, and stops using summaries that derive from them', async () => {
    const { projectId, sessionId } = await studySession('Allegati e riassunti');
    await say(projectId, sessionId, 'Ecco gli appunti da usare.', [file('appunti.md', `# Appunti\n${ATTACHMENT_SECRET}\n`)]);
    const appunti = (await client.getProject(projectId)).attachments![0]!;
    for (let index = 1; index <= 5; index += 1) await say(projectId, sessionId, `Messaggio allegati ${index}`);
    // Two compactions so far: the second extends the first and inherits its dependency on the attachment.
    const compactions = await summariesOf(projectId, 'compaction');
    expect(compactions).toHaveLength(2);
    const [summary, later] = compactions as [SummaryRow, SummaryRow];
    // The summarizer saw the attachment as name and ID, never its content; the stored summary cites only what the project knows.
    const input = requests.summary.map(summaryInput).find((candidate) => candidate.entries.some((entry) => entry.attachments?.length));
    expect(input!.entries.find((entry) => entry.attachments?.length)!.attachments).toEqual([{ attachmentId: appunti.attachmentId, name: 'appunti.md' }]);
    expect(requests.summary.join('\n')).not.toContain(ATTACHMENT_SECRET);
    expect(summary.attachment_ids).toEqual([appunti.attachmentId]);
    expect(summary.text).toContain(`«appunti.md» (ID ${appunti.attachmentId}): serve per gli esempi`);
    expect(summary.text).not.toContain('nome-inventato');
    expect(summary.text).not.toContain(ATTACHMENT_SECRET);
    expect(later.attachment_ids).toEqual([appunti.attachmentId]);
    expect(later.text).toContain(`«appunti.md» (ID ${appunti.attachmentId})`);
    // A recent message with an attachment is in the Tutor context by name and ID while the attachment is active.
    await say(projectId, sessionId, 'Ecco anche una nota breve.', [file('nota.txt', 'testo della nota')]);
    const nota = (await client.getProject(projectId)).attachments!.find((attachment) => attachment.name === 'nota.txt')!;
    expect(requests.tutor.at(-1)).toContain(later.text.split('\n\n')[0]);
    expect(requests.tutor.at(-1)).toContain(nota.attachmentId);

    // Archiving the first attachment: the next call uses the placeholder and a new summary built from the log.
    await database.pool.query("UPDATE project_attachments SET status='archived' WHERE id=$1", [appunti.attachmentId]);
    await database.pool.query("UPDATE project_attachments SET status='archived' WHERE id=$1", [nota.attachmentId]);
    const generated = requests.summary.length;
    await say(projectId, sessionId, 'Dopo l’archiviazione.');
    const staleRows = (await summariesOf(projectId, 'compaction')).filter((row) => [summary.id, later.id].includes(row.id));
    expect(staleRows.map((row) => row.invalidation_reason)).toEqual(['source_archived', 'source_archived']);
    const tutorInput = requests.tutor.at(-1)!;
    expect(tutorInput).toContain('[allegato archiviato: nota.txt]');
    expect(tutorInput).not.toContain(nota.attachmentId);
    expect(tutorInput).not.toContain(summary.text.split('\n\n')[0]!);
    expect(tutorInput).not.toContain(later.text.split('\n\n')[0]!);
    const rebuilt = requests.summary.slice(generated).map(summaryInput).find((candidate) => candidate.kind === 'compaction')!;
    expect(rebuilt.previousSummary).toBeUndefined();
    expect(rebuilt.entries.find((entry) => entry.text === 'Ecco gli appunti da usare.')!.attachments).toEqual(['[allegato archiviato: appunti.md]']);
    const current = (await summariesOf(projectId, 'compaction')).filter((row) => row.invalidated_at === null);
    expect(current.length).toBeGreaterThanOrEqual(1);
    for (const row of current) {
      expect(row.attachment_ids).toEqual([]);
      expect(row.text).not.toContain(appunti.attachmentId);
    }
    // The log keeps the messages and their attachments.
    expect((await entriesOf(projectId)).find((entry) => entry.text === 'Ecco gli appunti da usare.')!.attachmentIds).toEqual([appunti.attachmentId]);
  }, 400_000);

  it('the invalidation point used by archiving and deletion marks every summary that depends on the attachments', async () => {
    const { projectId, sessionId } = await studySession('Punto di invalidazione');
    await say(projectId, sessionId, 'Allego una scheda.', [file('scheda.md', 'scheda')]);
    const scheda = (await client.getProject(projectId)).attachments![0]!;
    for (let index = 1; index <= 3; index += 1) await say(projectId, sessionId, `Messaggio punto ${index}`);
    const [summary] = await summariesOf(projectId, 'compaction');
    expect(summary!.attachment_ids).toEqual([scheda.attachmentId]);
    expect(await invalidateSummariesForAttachments(database.pool, [scheda.attachmentId], 'source_deleted', new Date('2026-01-02T03:04:05.000Z'))).toBe(1);
    expect((await summariesOf(projectId, 'compaction'))[0]).toMatchObject({ invalidation_reason: 'source_deleted' });
    expect(await invalidateSummariesForAttachments(database.pool, [scheda.attachmentId], 'source_deleted', new Date())).toBe(0);
  }, 300_000);

  it('erasing a session removes the summaries made from it, and erasing the project removes all of them', async () => {
    const { projectId, sessionId } = await studySession('Cancellazione dei riassunti');
    await say(projectId, sessionId, 'Allego un documento privato.', [file('privato.md', ATTACHMENT_SECRET)]);
    for (let index = 1; index <= 3; index += 1) await say(projectId, sessionId, `Messaggio privato ${index}`);
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await expect.poll(async () => (await summariesOf(projectId, 'chat')).length, { timeout: 120_000 }).toBeGreaterThanOrEqual(1);
    expect((await summariesOf(projectId, 'compaction')).length).toBeGreaterThanOrEqual(1);
    await environment.runCli(['erase', '--session', sessionId]);
    expect(await summariesOf(projectId)).toEqual([]);
    expect((await database.pool.query('SELECT 1 FROM tutor_entries WHERE project_id=$1', [projectId])).rowCount).toBe(0);

    const second = await studySession('Cancellazione del progetto');
    for (let index = 1; index <= 4; index += 1) await say(second.projectId, second.sessionId, `Messaggio progetto ${index}`);
    expect((await summariesOf(second.projectId)).length).toBeGreaterThanOrEqual(1);
    await environment.runCli(['erase', '--project', second.projectId]);
    expect(await summariesOf(second.projectId)).toEqual([]);
    expect((await database.pool.query('SELECT 1 FROM context_summary_attempts WHERE project_id=$1', [second.projectId])).rowCount).toBe(0);
  }, 400_000);
});

type Pool = DatabaseConnection['pool'];

/** A session with `turns` learner messages, each answered. Three turns or fewer stay below the automatic compaction threshold. */
async function conversation(topic: string, turns: number, firstAttachments?: { name: string; contentBase64: string }[]) {
  const { projectId, sessionId } = await studySession(topic);
  for (let index = 1; index <= turns; index += 1) await say(projectId, sessionId, `Messaggio ${index} di ${topic}`, index === 1 ? firstAttachments : undefined);
  const entries = (await client.getProject(projectId)).conversation!.entries!;
  return { projectId, sessionId, entries };
}

const ensure = (pool: Pool, projectId: string, sessionId: string | null, kind: 'compaction' | 'chat' = 'compaction'): Promise<SummaryResult> => ensureSummary({
  pool, vault: new CredentialVault(pool), now: () => new Date(), kind, accountId, projectId, sessionId, compactionThreshold: 2,
});
const lastCompactionBody = (): string => requests.summary.findLast((body) => summaryInput(body).kind === 'compaction')!;
const activeSummaries = async (projectId: string, kind: string) => (await summariesOf(projectId, kind)).filter((row) => row.invalidated_at === null);

describe('FIXT12: review findings on the context summaries, through ensureSummary', () => {
  it.each(['stored', 'failed'])('a second pause survives the %s summary of the first and covers the intervening message exactly once', async (firstOutcome) => {
    const topic = `Due pause ${firstOutcome}`;
    const { projectId, sessionId } = await conversation(topic, 1);
    const { pool } = database;
    const runtime = { pool, vault: new CredentialVault(pool), accountId, projectId, sessionId, now: () => new Date() };
    const now = new Date();
    const pause = async (version: number) => {
      const ended = await endLearningSession(pool, { accountId, projectId, sessionId, commandId: newCommandId(), expectedActivationVersion: version, now });
      expect(ended.kind).toBe('completed');
    };
    // Same learner clock on both pauses. The second process exits after committing the pause, before starting its summary.
    await pause(1);
    const gate = { kind: 'continuity' as const, arrived: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    hold = gate;
    if (firstOutcome === 'failed') summaryFault = { mode: 'fail', marker: topic, kind: 'continuity' };
    const first = settleContinuity(runtime);
    let messageId: string;
    let previous: Awaited<typeof first>;
    try {
      await gate.arrived.promise;
      await client.activateSession(projectId, { commandId: newCommandId(), sessionId, nodeId: 'joins', expectedActivationVersion: 2 });
      const turnId = (await client.getProject(projectId)).conversation!.turnId!;
      await client.stopTutor(projectId, { commandId: newCommandId(), sessionId, turnId, expectedActivationVersion: 3 });
      const sent = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 3, text: 'Resta da capire il caso senza corrispondenze.' });
      messageId = sent.refs.entryId!;
      expect((await entriesOf(projectId)).find((entry) => entry.entryId === messageId)?.delivery).toBe('delivered');
      await pause(3);
    } finally {
      hold = null;
      gate.release.resolve();
      try { previous = await first; } finally { summaryFault = undefined; }
    }
    expect(!!previous).toBe(firstOutcome === 'stored');
    const [left, right] = await Promise.all([settleContinuity(runtime), settleContinuity(runtime)]);
    const summaries = await activeSummaries(projectId, 'continuity');
    expect(summaries.flatMap((row) => row.source_entry_ids).filter((id) => id === messageId)).toEqual([messageId]);
    expect(summaries.at(-1)?.based_on_id).toBe(previous?.id ?? null);
    expect([left?.id, right?.id]).toEqual([summaries.at(-1)!.id, summaries.at(-1)!.id]);
  }, 180_000);

  it('cancelling while a continuity summary is being stored never lets the next caller fold its sources a second time', async () => {
    const { projectId, sessionId, entries } = await conversation('Scrittura dopo interruzione', 1);
    const { pool } = database;
    const runtime = { pool, vault: new CredentialVault(pool), accountId, projectId, sessionId, now: () => new Date() };
    const pause = await endLearningSession(pool, { accountId, projectId, sessionId, commandId: newCommandId(), expectedActivationVersion: 1, now: new Date() });
    expect(pause.kind).toBe('completed');
    // The provider has finished, but the project row prevents the summary transaction from committing yet.
    const writer = await pool.connect();
    const controller = new AbortController();
    const calls = () => requests.summary.filter((body) => summaryInput(body).kind === 'continuity').length;
    const before = calls();
    let first: ReturnType<typeof settleContinuity> | undefined;
    let next: ReturnType<typeof settleContinuity> | undefined;
    try {
      await writer.query('BEGIN');
      const { rows: [blocker] } = await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid FROM projects WHERE id=$1 FOR UPDATE', [projectId]);
      const stalled = async () => (await pool.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND (wait_event='advisory' OR $1=ANY(pg_blocking_pids(pid)))`, [blocker!.pid])).rowCount;
      first = settleContinuity({ ...runtime, signal: controller.signal });
      await expect.poll(stalled, { timeout: 15_000 }).toBe(1);
      controller.abort();
      next = settleContinuity(runtime);
      await expect.poll(stalled, { timeout: 15_000 }).toBe(2);
      // A waiter can still cancel before the writer finishes. Its disconnected backend may remain blocked until then.
      const waiter = new AbortController();
      const cancelled = settleContinuity({ ...runtime, signal: waiter.signal });
      await expect.poll(stalled, { timeout: 15_000 }).toBe(3);
      waiter.abort();
      await expect(cancelled).rejects.toThrow();
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
      await Promise.allSettled([first, next]);
    }
    const stored = await activeSummaries(projectId, 'continuity');
    expect(stored.flatMap((row) => row.source_entry_ids)).toEqual(entries.map((entry) => entry.entryId));
    expect(calls() - before).toBe(1);
    expect((await next)?.id).toBe(stored[0]!.id);
  }, 120_000);

  it('P1-1: concurrent summaries never wait for a connection while holding the lock of their scope', async () => {
    const [first, second] = [await conversation('Pool uno', 2), await conversation('Pool due', 2)];
    // Two connections: with a held lock connection and nested queries on the same pool, both generators would wait for one another.
    const smallDatabase = createDatabase(environment.databaseUrl, 2);
    const small = smallDatabase.pool;
    try {
      const vault = new CredentialVault(small);
      await vault.initialize();
      const settled = await Promise.race([
        Promise.all([ensure(small, first.projectId, first.sessionId), ensure(small, second.projectId, second.sessionId)]),
        delay(20_000).then(() => 'stuck' as const),
      ]);
      expect(settled).not.toBe('stuck');
      expect((settled as SummaryResult[]).map((result) => result.outcome)).toEqual(['generated', 'generated']);
    } finally {
      // Not awaited: if the generators are stuck, waiting for their connections would hang the test instead of failing it.
      small.end().catch(() => undefined);
    }
  }, 180_000);

  it('P1-2: a summary erased after it was read is never returned', async () => {
    const { projectId, sessionId } = await conversation('Cancellato', 2);
    const stored = await ensure(database.pool, projectId, null, 'chat');
    expect(stored.outcome).toBe('generated');
    // `erase` removes the summary right after `ensureSummary` read it and before it decides what to return.
    let armed = true;
    const hooked = new Proxy(database.pool, {
      get(target, property, receiver) {
        if (property !== 'query') return Reflect.get(target, property, receiver);
        return async (...args: Parameters<Pool['query']>) => {
          const result = await (target.query as (...rest: unknown[]) => Promise<unknown>)(...args);
          if (armed && typeof args[0] === 'string' && /^\s*SELECT id, kind, session_id/.test(args[0])) {
            armed = false;
            await target.query('DELETE FROM context_summaries WHERE project_id=$1', [projectId]);
          }
          return result;
        };
      },
    });
    const result = await ensure(hooked, projectId, sessionId, 'chat');
    expect(armed).toBe(false);
    expect(result.summary).toBeNull();
    expect(await activeSummaries(projectId, 'chat')).toEqual([]);
  }, 180_000);

  it('P2-3: a generation whose source attachment was archived meanwhile is discarded and rebuilt with the placeholder', async () => {
    const { projectId, sessionId } = await conversation('Allegato che cambia', 3, [file('appunti.md', 'appunti')]);
    const attachment = (await client.getProject(projectId)).attachments![0]!;
    hold = { arrived: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    const { arrived, release } = hold;
    try {
      const running = ensure(database.pool, projectId, sessionId);
      await arrived.promise;
      await database.pool.query("UPDATE project_attachments SET status='archived' WHERE id=$1", [attachment.attachmentId]);
      release.resolve();
      expect((await running).outcome).toBe('discarded');
    } finally { hold = null; release.resolve(); }
    expect(await activeSummaries(projectId, 'compaction')).toEqual([]);
    const rebuilt = await ensure(database.pool, projectId, sessionId);
    expect(rebuilt.outcome).toBe('generated');
    expect(summaryInput(lastCompactionBody()).entries.find((entry) => entry.text.startsWith('Messaggio 1'))!.attachments).toEqual(['[allegato archiviato: appunti.md]']);
    expect((await activeSummaries(projectId, 'compaction')).every((row) => row.attachment_ids.length === 0)).toBe(true);
  }, 180_000);

  it('P2-4: a queued message that is delivered after later entries was covered is still folded in', async () => {
    const { projectId, sessionId, entries } = await conversation('Consegna tardiva', 4);
    const queued = entries.filter((entry) => entry.author === 'learner')[2]!;
    await database.pool.query("UPDATE tutor_entries SET delivery_status='queued' WHERE id=$1", [queued.entryId]);
    await ensure(database.pool, projectId, sessionId);
    const early = await activeSummaries(projectId, 'compaction');
    expect(early.length).toBeGreaterThan(0);
    for (const row of early) expect(row.covered_seq).toBeLessThan(queued.seq);
    await database.pool.query("UPDATE tutor_entries SET delivery_status='delivered' WHERE id=$1", [queued.entryId]);
    await ensure(database.pool, projectId, sessionId);
    const folded = (await activeSummaries(projectId, 'compaction')).flatMap((row) => row.source_entry_ids);
    expect(folded).toContain(queued.entryId);
  }, 180_000);

  it('P2-5: the didactic content of a block reaches the summarizer, except the result of a prediction not yet revealed', async () => {
    const { projectId, sessionId, entries } = await conversation('Blocchi', 3);
    const [stepsEntry, predictEntry] = entries.filter((entry) => entry.author === 'tutor') as [typeof entries[number], typeof entries[number]];
    const block = (entryId: string, type: string, content: object) => database.pool.query(
      'INSERT INTO tutor_blocks (id, entry_id, session_id, project_id, type, content, semantic_summary) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)',
      [crypto.randomUUID(), entryId, sessionId, projectId, type, JSON.stringify(content), `Blocco ${type}.`]);
    await block(stepsEntry.entryId, 'steps', { steps: [{ text: 'ESEMPIO-NEL-PASSO-UNO' }, { text: 'ESEMPIO-NEL-PASSO-DUE' }] });
    await block(predictEntry.entryId, 'predict', { question: 'DOMANDA-DELLA-PREVISIONE', options: ['A', 'B'], reveal: { text: 'RISULTATO-RISERVATO' } });
    await ensure(database.pool, projectId, sessionId);
    const sent = JSON.stringify(summaryInput(lastCompactionBody()));
    expect(sent).toContain('ESEMPIO-NEL-PASSO-UNO');
    expect(sent).toContain('ESEMPIO-NEL-PASSO-DUE');
    expect(sent).toContain('DOMANDA-DELLA-PREVISIONE');
    expect(sent).not.toContain('RISULTATO-RISERVATO');

    const prediction = (await entriesOf(projectId)).find((entry) => entry.entryId === predictEntry.entryId)!.artifacts![0]!;
    expect((await activeSummaries(projectId, 'compaction')).some((row) => row.source_entry_ids.includes(predictEntry.entryId))).toBe(true);
    const readDuring = async (change: () => Promise<unknown>) => {
      const first = requests.tutor.length;
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      historyRequest = { args: { sessionId, before: predictEntry.seq + 1, limit: 1 }, arrived, release };
      const turn = say(projectId, sessionId, 'Qual era la mia previsione?');
      try {
        await Promise.race([arrived.promise, turn.then(() => { throw new Error('Tutor did not request the page'); })]);
        await change();
      } finally { release.resolve(); }
      await turn;
      expect(requests.tutor[first]).not.toContain('RISULTATO-RISERVATO');
      const messages = (JSON.parse(requests.tutor[first + 1]!) as { messages: ChatMessage[] }).messages;
      const result = messages.find((message) => message.role === 'tool')!.content;
      const text = typeof result === 'string' ? result : result.map((part) => part.text).join('');
      const page = JSON.parse(/<dati_non_attendibili>([\s\S]*)<\/dati_non_attendibili>/.exec(text)![1]!);
      expect(page.items).toMatchObject([{ entryId: predictEntry.entryId }]);
      return page.items[0];
    };
    const confirmed = await readDuring(() => client.recordArtifactInteraction(projectId, {
      commandId: newCommandId(), artifactId: prediction.artifactId, sessionId, choice: 2,
    }));
    expect(confirmed.prediction).toEqual({ question: 'DOMANDA-DELLA-PREVISIONE', choice: 'B', result: 'RISULTATO-RISERVATO' });
    const reported = await readDuring(() => client.recordArtifactInteraction(projectId, {
      commandId: newCommandId(), artifactId: prediction.artifactId, version: 1, kind: 'report', value: { reason: 'wrong' },
    }));
    expect(reported).not.toHaveProperty('prediction');
    expect(JSON.stringify(await entriesOf(projectId))).not.toContain('RISULTATO-RISERVATO');
  }, 180_000);

  it('D14: the project summary cannot reveal another chat’s choice and result to the next Tutor', async () => {
    const { projectId, sessionId, entries } = await conversation('Previsione privata', 1);
    const entryId = entries.find((entry) => entry.author === 'tutor')!.entryId;
    const artifactId = crypto.randomUUID();
    const content = { question: 'QUALE-RIGA?', options: ['A', 'B'], reveal: { text: 'ESITO-SOLO-IN-A' } };
    await database.pool.query(`INSERT INTO tutor_blocks (id, entry_id, session_id, project_id, type, content, semantic_summary)
      VALUES ($1,$2,$3,$4,'predict',$5::jsonb,'Prevedi la riga.')`, [artifactId, entryId, sessionId, projectId, JSON.stringify(content)]);
    await client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId, sessionId, choice: 2 });
    const local = await readSummarySources(database.pool, { projectId, sessionId, afterSeq: 0 });
    expect(local.find((entry) => entry.entryId === entryId)?.text).toContain('scelta: B. risultato: ESITO-SOLO-IN-A');
    const shared = await ensure(database.pool, projectId, null, 'chat');
    const input = summaryInput(requests.summary.findLast((body) => summaryInput(body).kind === 'chat')!);
    const first = requests.tutor.length;
    const next = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'joins', newChat: true });
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: next.refs.sessionId!, expectedActivationVersion: 2, text: 'Riprendiamo.' });
    await expect.poll(async () => (await entriesOf(projectId)).some((entry) => entry.author === 'tutor'), { timeout: 30_000 }).toBe(true);
    expect(requests.tutor[first]).toContain(shared.summary!.text.trim());
    expect(requests.tutor[first]).not.toContain('ESITO-SOLO-IN-A');
    expect(JSON.stringify(input.entries)).toContain('QUALE-RIGA?');
    expect(JSON.stringify(input.entries)).not.toMatch(/ESITO-SOLO-IN-A|scelta: B/);
  }, 180_000);

  it('P2-6: an attachment reached only through a citation of an entry is a dependency of the summary', async () => {
    const { projectId, sessionId, entries } = await conversation('Citazione', 1, [file('fonte.md', 'fonte')]);
    const attachment = (await client.getProject(projectId)).attachments![0]!;
    const tutorEntry = entries.find((entry) => entry.author === 'tutor')!;
    const source = { sourceKind: 'attachment', attachmentId: attachment.attachmentId, digest: 'x', derivation: 'quoted_passage' };
    await database.pool.query('UPDATE tutor_entries SET citations=$2::jsonb WHERE id=$1', [tutorEntry.entryId, JSON.stringify([{ path: 'allegati/fonte.md', kind: 'file', source, startLine: 1, endLine: 1, content: 'fonte' }])]);
    // The message that carried the attachment is not part of what is folded: only the citation leads to it.
    const sources = await readSummarySources(database.pool, { projectId, sessionId, afterSeq: entries[0]!.seq });
    expect(sources.find((entry) => entry.entryId === tutorEntry.entryId)!.attachments).toEqual([{ attachmentId: attachment.attachmentId, name: 'fonte.md', status: 'active' }]);
  }, 180_000);

  it('P2-7: the attempts of the summarizer count in the cost measurements', async () => {
    const { projectId, sessionId } = await conversation('Costi', 2);
    const costs = async () => (JSON.parse(await environment.runCli(['measurements', 'costs'])) as { invocations: number }).invocations;
    expect((await ensure(database.pool, projectId, sessionId)).outcome).toBe('generated');
    // The instance-wide cost report must equal every attempt actually sent, background pool attempts included.
    const recorded = async () => Number((await database.pool.query<{ total: string }>(
      `SELECT (SELECT count(*) FROM provider_attempts) + (SELECT count(*) FROM context_summary_attempts WHERE outcome <> 'unavailable') AS total`)).rows[0]!.total);
    expect((await database.pool.query("SELECT 1 FROM context_summary_attempts WHERE project_id=$1 AND kind='compaction' AND outcome='stored'", [projectId])).rowCount).toBe(1);
    await expect.poll(async () => (await costs()) - (await recorded()), { timeout: 120_000 }).toBe(0);
  }, 180_000);
});
