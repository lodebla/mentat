// T12 public API: compaction and the chat summary for generators, with a controlled provider. The log and the public API never
// carry a summary; sources, covered sequence and attachment dependencies are recorded; failures lose nothing; erasure removes them.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, invalidateSummariesForAttachments, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Role = 'roadmap' | 'generator' | 'solver' | 'tutor' | 'summary';
const requests: Record<Role, string[]> = { roadmap: [], generator: [], solver: [], tutor: [], summary: [] };
let summaryMode: 'ok' | 'fail' | 'invalid' = 'ok';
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

beforeAll(async () => {
  provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input: { model: Role; tools: { function: { name: string } }[] } = JSON.parse(body);
      requests[input.model].push(body);
      if (input.model === 'summary' && summaryMode === 'fail') {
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
      else if (input.model === 'summary' && summaryMode === 'invalid') output = { riassunto: 'campo sbagliato' };
      else if (input.model === 'summary') {
        const data = summaryInput(body);
        const cited = data.entries.flatMap((entry) => (entry.attachments ?? []).flatMap((attachment) => typeof attachment === 'string' ? [] : [attachment.attachmentId]));
        summaryCount += 1;
        // The model also names an attachment that does not exist, and adds a name of its own: neither may reach the stored text.
        output = { summary: `Sintesi n${summaryCount}`, attachments: [...cited.map((attachmentId) => ({ attachmentId, relevance: 'serve per gli esempi', name: 'nome-inventato.txt' })), { attachmentId: crypto.randomUUID(), relevance: 'inesistente' }] };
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
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
}, 180_000);

afterAll(async () => {
  await database?.pool.end();
  await environment?.close();
  if (provider?.listening) { const closed = once(provider, 'close'); provider.closeAllConnections(); provider.close(); await closed; }
}, 60_000);

async function studySession(topic: string): Promise<{ projectId: string; sessionId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(project.projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(project.projectId)).roadmap!.version });
  const activation = await client.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  return { projectId: project.projectId, sessionId: activation.refs.sessionId! };
}

/** Sends one learner message and waits until the Tutor reply to it is in the conversation. */
async function say(projectId: string, sessionId: string, text: string, attachments?: { name: string; contentBase64: string }[]): Promise<void> {
  const count = async () => (await client.getProject(projectId)).conversation?.entries?.length ?? 0;
  const before = await count();
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text, ...(attachments ? { attachments } : {}) });
  await expect.poll(count, { timeout: 40_000 }).toBeGreaterThanOrEqual(before + 2);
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
    const calls = requests.summary.map(summaryInput).filter((input) => input.kind === 'compaction');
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
    for (let index = 1; index <= 3; index += 1) await say(projectId, sessionId, `Domanda guasto ${index}`);
    const before = requests.summary.length;
    summaryMode = 'fail';
    await say(projectId, sessionId, 'Domanda guasto 4');
    expect(requests.summary.length - before).toBe(2);
    expect(await summariesOf(projectId)).toHaveLength(0);
    expect(requests.tutor.find((body) => body.includes('Domanda guasto 4'))).toContain('Domanda guasto 1');
    const attempts = await database.pool.query<{ outcome: string; failure: string | null }>('SELECT outcome, failure FROM context_summary_attempts WHERE project_id=$1 ORDER BY started_at, attempt_number', [projectId]);
    expect(attempts.rows).toEqual([{ outcome: 'failed', failure: 'provider_error_500' }, { outcome: 'failed', failure: 'provider_error_500' }]);
    summaryMode = 'invalid';
    await say(projectId, sessionId, 'Domanda guasto 5');
    expect(await summariesOf(projectId)).toHaveLength(0);
    expect(requests.tutor.find((body) => body.includes('Domanda guasto 5'))).toContain('Domanda guasto 1');
    const invalid = await database.pool.query<{ failure: string | null }>("SELECT failure FROM context_summary_attempts WHERE project_id=$1 AND failure='invalid_output'", [projectId]);
    expect(invalid.rowCount).toBe(2);
    // Every message and every Tutor answer is still there, and the conversation is not blocked.
    expect(await entriesOf(projectId)).toHaveLength(10);
    summaryMode = 'ok';
    await say(projectId, sessionId, 'Domanda guasto 6');
    const [summary] = await summariesOf(projectId, 'compaction');
    expect(summary).toBeDefined();
    expect(requests.tutor.find((body) => body.includes('Domanda guasto 6'))).not.toContain('Domanda guasto 1');
    expect(await entriesOf(projectId)).toHaveLength(12);
  }, 300_000);

  it('generators receive the chat summary, built incrementally and shared by their invocations, never the transcript', async () => {
    const { projectId, sessionId } = await studySession('Riassunto per i generatori');
    await say(projectId, sessionId, 'Lavoro in una cucina professionale e voglio esempi di ordini.');
    const prepare = async () => {
      const before = requests.generator.length;
      await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
      await expect.poll(() => requests.generator.length, { timeout: 60_000 }).toBeGreaterThanOrEqual(before + 2);
      return requests.generator.slice(before).filter((body) => userText(body).includes('chatSummary'));
    };
    const firstRound = await prepare();
    expect(firstRound.length).toBeGreaterThanOrEqual(1);
    for (const body of firstRound) {
      expect(body).not.toContain('cucina professionale');
      expect(body).toMatch(/Sintesi n\d+/);
    }
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.every((entry) => entry.status !== 'pending') ?? false, { timeout: 60_000 }).toBe(true);
    await say(projectId, sessionId, 'Preferisco confronti con il magazzino.');
    await prepare();
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.every((entry) => entry.status !== 'pending') ?? false, { timeout: 60_000 }).toBe(true);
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
    await expect.poll(async () => (await summariesOf(projectId, 'chat')).length, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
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
