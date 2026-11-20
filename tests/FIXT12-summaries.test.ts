// Review findings of T12 on the summaries: each test drives `ensureSummary` (the same function the Tutor turn and the exercise
// preparation call) against a real database, a controlled provider and deterministic interleavings, never against timing.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CredentialVault } from '../packages/secrets/src/vault';
import { createDatabase, readSummarySources, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import { ensureSummary, type SummaryResult } from '../apps/worker/src/context-summaries';

type Pool = DatabaseConnection['pool'];
type Role = 'roadmap' | 'generator' | 'solver' | 'tutor' | 'summary';
const requests: Record<Role, string[]> = { roadmap: [], generator: [], solver: [], tutor: [], summary: [] };
/** While set, the next summary request is held until the test releases it. */
let hold: { arrived: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | null = null;
let summaryCount = 0;
const performanceId = crypto.randomUUID();

let environment: TestEnvironment;
let provider: Server;
let database: DatabaseConnection;
let client: MentatClient;
let accountId = '';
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
interface SummaryInput { kind: string; entries: { seq: number; author: string; text: string; attachments?: (string | { attachmentId: string; name: string })[] }[] }
const summaryInput = (body: string): SummaryInput => JSON.parse(/<dati_non_attendibili>([\s\S]*)<\/dati_non_attendibili>/.exec(userText(body))![1]!);

const baseItem = {
  knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe di sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN' }, { id: 'o2', text: 'INNER JOIN' }], correctOptionIds: ['o1'],
  artifacts: [], estimatedDurationSeconds: 30, version: 1, status: 'draft',
};

beforeAll(async () => {
  provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', async () => {
      const input: { model: Role; tools: { function: { name: string } }[] } = JSON.parse(body);
      requests[input.model].push(body);
      if (input.model === 'summary' && hold && summaryInput(body).kind === 'compaction') {
        const current = hold;
        hold = null;
        current.arrived.resolve();
        await current.release.promise;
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
      else if (input.model === 'summary') {
        summaryCount += 1;
        const cited = summaryInput(body).entries.flatMap((entry) => (entry.attachments ?? []).flatMap((attachment) => typeof attachment === 'string' ? [] : [attachment.attachmentId]));
        output = { summary: `Sintesi n${summaryCount}`, attachments: cited.map((attachmentId) => ({ attachmentId, relevance: 'serve per gli esempi' })) };
      } else if (requests.tutor.length % 3 === 0) {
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
  // The default compaction threshold keeps the Tutor flow from summarizing by itself: the tests call `ensureSummary` directly.
  environment = await createTestEnvironment({ startWeb: true, startWorker: true });
  database = createDatabase(environment.databaseUrl);
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixt12@example.test', password: 'a-long-fixt12-password', birthYear: 1990 });
  accountId = (await database.pool.query<{ id: string }>('SELECT id FROM accounts LIMIT 1')).rows[0]!.id;
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  process.env.MENTAT_MASTER_KEY_FILE = environment.masterKeyFile;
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

async function say(projectId: string, sessionId: string, text: string, attachments?: { name: string; contentBase64: string }[]): Promise<void> {
  const count = async () => (await client.getProject(projectId)).conversation?.entries?.length ?? 0;
  const before = await count();
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text, ...(attachments ? { attachments } : {}) });
  await expect.poll(count, { timeout: 40_000 }).toBeGreaterThanOrEqual(before + 2);
}

/** A session with `turns` learner messages, each answered. */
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
const summaryRows = async (projectId: string, kind: string) => (await database.pool.query<{ id: string; covered_seq: number; source_entry_ids: string[]; attachment_ids: string[]; text: string }>(
  'SELECT id, covered_seq, source_entry_ids, attachment_ids, text FROM context_summaries WHERE project_id=$1 AND kind=$2 AND invalidated_at IS NULL ORDER BY covered_seq', [projectId, kind])).rows;

describe('FIXT12: review findings on the context summaries', () => {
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
      small.end().catch(() => undefined);
    }
  }, 120_000);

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
    expect(await summaryRows(projectId, 'chat')).toEqual([]);
  }, 120_000);

  it('P2-3: a generation whose source attachment was archived meanwhile is discarded and rebuilt with the placeholder', async () => {
    const { projectId, sessionId } = await conversation('Allegato che cambia', 3, [{ name: 'appunti.md', contentBase64: Buffer.from('appunti').toString('base64') }]);
    const attachment = (await client.getProject(projectId)).attachments![0]!;
    hold = { arrived: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    const { arrived, release } = hold;
    const running = ensure(database.pool, projectId, sessionId);
    await arrived.promise;
    await database.pool.query("UPDATE project_attachments SET status='archived' WHERE id=$1", [attachment.attachmentId]);
    release.resolve();
    expect((await running).outcome).toBe('discarded');
    expect(await summaryRows(projectId, 'compaction')).toEqual([]);
    const rebuilt = await ensure(database.pool, projectId, sessionId);
    expect(rebuilt.outcome).toBe('generated');
    expect(summaryInput(lastCompactionBody()).entries.find((entry) => entry.text.startsWith('Messaggio 1'))!.attachments).toEqual(['[allegato archiviato: appunti.md]']);
    expect((await summaryRows(projectId, 'compaction')).every((row) => row.attachment_ids.length === 0)).toBe(true);
  }, 120_000);

  it('P2-4: a queued message that is delivered after later entries was covered is still folded in', async () => {
    const { projectId, sessionId, entries } = await conversation('Consegna tardiva', 4);
    const queued = entries.filter((entry) => entry.author === 'learner')[2]!;
    await database.pool.query("UPDATE tutor_entries SET delivery_status='queued' WHERE id=$1", [queued.entryId]);
    await ensure(database.pool, projectId, sessionId);
    const early = await summaryRows(projectId, 'compaction');
    expect(early.length).toBeGreaterThan(0);
    for (const row of early) expect(row.covered_seq).toBeLessThan(queued.seq);
    await database.pool.query("UPDATE tutor_entries SET delivery_status='delivered' WHERE id=$1", [queued.entryId]);
    await ensure(database.pool, projectId, sessionId);
    const folded = (await summaryRows(projectId, 'compaction')).flatMap((row) => row.source_entry_ids);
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
  }, 180_000);

  it('P2-6: an attachment reached only through a citation of an entry is a dependency of the summary', async () => {
    const { projectId, sessionId, entries } = await conversation('Citazione', 1, [{ name: 'fonte.md', contentBase64: Buffer.from('fonte').toString('base64') }]);
    const attachment = (await client.getProject(projectId)).attachments![0]!;
    const tutorEntry = entries.find((entry) => entry.author === 'tutor')!;
    const source = { sourceKind: 'attachment', attachmentId: attachment.attachmentId, digest: 'x', derivation: 'quoted_passage' };
    await database.pool.query('UPDATE tutor_entries SET citations=$2::jsonb WHERE id=$1', [tutorEntry.entryId, JSON.stringify([{ path: 'allegati/fonte.md', kind: 'file', source, startLine: 1, endLine: 1, content: 'fonte' }])]);
    // The message that carried the attachment is not part of what is folded: only the citation leads to it.
    const sources = await readSummarySources(database.pool, { projectId, sessionId, afterSeq: entries[0]!.seq });
    expect(sources.find((entry) => entry.entryId === tutorEntry.entryId)!.attachments).toEqual([{ attachmentId: attachment.attachmentId, name: 'fonte.md', status: 'active' }]);
  }, 120_000);

  it('P2-7: the attempts of the summarizer count in the cost measurements', async () => {
    const { projectId, sessionId } = await conversation('Costi', 2);
    const costs = async () => (JSON.parse(await environment.runCli(['measurements', 'costs'])) as { invocations: number }).invocations;
    expect((await ensure(database.pool, projectId, sessionId)).outcome).toBe('generated');
    // The background pool of exercises may still be adding its own attempts: the total must equal every attempt actually sent.
    const recorded = async () => Number((await database.pool.query<{ total: string }>(
      `SELECT (SELECT count(*) FROM provider_attempts) + (SELECT count(*) FROM context_summary_attempts WHERE outcome <> 'unavailable') AS total`)).rows[0]!.total);
    expect((await database.pool.query("SELECT 1 FROM context_summary_attempts WHERE project_id=$1 AND outcome='stored'", [projectId])).rowCount).toBe(1);
    await expect.poll(async () => (await costs()) - (await recorded()), { timeout: 20_000 }).toBe(0);
  }, 120_000);
});
