// FIXI09: the review findings of I09 on the cost of the continuity and compaction summaries. Each test drives `ensureSummary` against a real database, a controlled provider and
// deterministic interleavings, never against timing. Harness copied from tests/FIXT12-summaries.test.ts.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CredentialVault } from '../packages/secrets/src/vault';
import { createDatabase, eraseTargetedObject, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import { ensureSummary, type SummaryResult } from '../apps/worker/src/context-summaries';

type Pool = DatabaseConnection['pool'];
type Role = 'roadmap' | 'generator' | 'solver' | 'tutor' | 'summary';
const requests: Record<Role, string[]> = { roadmap: [], generator: [], solver: [], tutor: [], summary: [] };
/** While set, the next summary request is held until the test releases it. */
let hold: { arrived: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | null = null;
let summaryCount = 0;
/** What the next summary requests get: an answer, an HTTP 429, or a stream that returns its usage and is then cut. */
let summaryMode: 'ok' | 'rate_limited' | 'cut_after_usage' = 'ok';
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
      if (input.model === 'summary' && summaryMode === 'rate_limited') { response.writeHead(429, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'rate limited' } })); return; }
      if (input.model === 'summary' && summaryMode === 'cut_after_usage') {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        response.write(`data: ${JSON.stringify({ id: 'cut', object: 'chat.completion.chunk', created: 1, model: 'cut', choices: [{ index: 0, delta: { content: 'in corso' } }], usage: { prompt_tokens: 500, completion_tokens: 7 } })}\n\n`);
        setTimeout(() => response.destroy(), 50);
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
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixi09@example.test', password: 'a-long-fixi09-password', birthYear: 1990 });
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
const costsOf = async (projectId: string) => {
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/costs`);
  expect(response.status).toBe(200);
  return await response.json() as { sessions: { sessionId: string; roles: { role: string; calls: number; byProvenance: Record<string, number>; callsWithoutKnownCost: number; tokens: { callsReporting: number; input: number | null } }[]; callList: { role: string; status: string; provenance: string; usd: number | null }[] }[]; outsideSessions: { calls: number; callList: { role: string; callId: string }[] } };
};
const attemptsOf = async (projectId: string) => (await database.pool.query<{ outcome: string; kind: string; session_id: string | null; cost_provenance: string | null; cost_usd: string | null; token_usage: { input?: number } | null }>(
  'SELECT outcome, kind, session_id, cost_provenance, cost_usd::text, token_usage FROM context_summary_attempts WHERE project_id=$1 ORDER BY started_at, attempt_number', [projectId])).rows;

describe('FIXI09: the cost of the summaries', () => {
  it('P2-1: a summary whose session was erased while the provider answered is discarded, without an error and without leaving an attempt', async () => {
    const { projectId, sessionId } = await conversation('Erase durante il riassunto', 2);
    hold = { arrived: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    const { arrived, release } = hold;
    const running = ensure(database.pool, projectId, sessionId);
    await arrived.promise;
    await eraseTargetedObject(database.pool, { objectType: 'session', objectId: sessionId, now: new Date() });
    release.resolve();
    // The attempt would name a session that no longer exists: it is not recorded, and nothing fails.
    await expect(running).resolves.toEqual(expect.objectContaining({ outcome: 'discarded' }));
    expect(await attemptsOf(projectId)).toEqual([]);
  }, 180_000);

  it('P2-2 and the fact of P2-4: a rejected summary is read as not executed, the tokens a cut stream returned are kept, and every attempt with a cost publishes costs_updated', async () => {
    const { projectId, sessionId } = await conversation('Errori del riassunto', 2);
    summaryMode = 'rate_limited';
    try {
      expect((await ensure(database.pool, projectId, sessionId)).outcome).toBe('failed');
    } finally { summaryMode = 'ok'; }
    const rejected = await attemptsOf(projectId);
    expect(rejected).toEqual([expect.objectContaining({ outcome: 'failed', kind: 'compaction', session_id: sessionId, cost_provenance: 'not_executed' })]);
    expect(Number(rejected[0]!.cost_usd)).toBe(0);
    const afterRejection = (await costsOf(projectId)).sessions.find((entry) => entry.sessionId === sessionId)!;
    const summaryRole = afterRejection.roles.find((role) => role.role === 'continuity_summary')!;
    expect(summaryRole.byProvenance.not_executed).toBe(1);
    expect(summaryRole.callsWithoutKnownCost).toBe(0);
    expect(afterRejection.callList.filter((call) => call.role === 'continuity_summary')).toEqual([expect.objectContaining({ status: 'rejected', provenance: 'not_executed', usd: 0 })]);

    summaryMode = 'cut_after_usage';
    try {
      expect((await ensure(database.pool, projectId, sessionId)).outcome).toBe('failed');
    } finally { summaryMode = 'ok'; }
    const cut = (await attemptsOf(projectId)).slice(1);
    expect(cut.length).toBeGreaterThan(0);
    for (const attempt of cut) expect(attempt).toEqual(expect.objectContaining({ outcome: 'failed', token_usage: expect.objectContaining({ input: 500 }) }));
    const tokens = (await costsOf(projectId)).sessions.find((entry) => entry.sessionId === sessionId)!.roles.find((role) => role.role === 'continuity_summary')!.tokens;
    expect(tokens.callsReporting).toBe(cut.length);
    expect(tokens.input).toBe(500 * cut.length);

    // Every attempt with a cost to read told the open tabs, on the session it belongs to.
    const facts = (await database.pool.query<{ data: { sessionId: string | null }; session_id: string | null }>("SELECT data, session_id FROM project_events WHERE project_id = $1 AND event_type = 'costs_updated' ORDER BY seq", [projectId])).rows;
    expect(facts).toHaveLength(1 + cut.length);
    for (const fact of facts) expect(fact).toEqual({ data: { sessionId }, session_id: sessionId });
  }, 240_000);

  it('P2-3: the attempts recorded before the session was kept are neither costs outside the sessions nor read at all, while the chat summaries of the project still are', async () => {
    const { projectId } = await conversation('Riassunti storici', 2);
    const config = (await database.pool.query<{ model_config_id: string }>("SELECT model_config_id FROM model_configurations WHERE role = 'continuity_summary' LIMIT 1")).rows[0]!.model_config_id;
    const legacy = async (kind: 'continuity' | 'compaction' | 'chat') => database.pool.query(
      `INSERT INTO context_summary_attempts (id, account_id, project_id, kind, attempt_number, model_config_id, outcome, started_at, duration_ms, token_usage, cost_usd, cost_provenance)
       VALUES ($1, $2, $3, $4, 1, $5, 'stored', now(), 10, '{"input":10}'::jsonb, 0.5, 'provider_reported')`, [crypto.randomUUID(), accountId, projectId, kind, config]);
    await legacy('continuity');
    await legacy('compaction');
    await legacy('chat');
    const read = await costsOf(projectId);
    expect(read.outsideSessions.callList.filter((call) => call.role === 'continuity_summary')).toHaveLength(1);
    expect(read.sessions.flatMap((entry) => entry.callList).filter((call) => call.role === 'continuity_summary')).toEqual([]);
  }, 180_000);
});
