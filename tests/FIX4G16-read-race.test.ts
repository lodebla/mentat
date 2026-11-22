// FIX4G16: the result of a read on demand and its id in the provenance are written together under the lock of the project the sweep of an attachment takes; if the sweep went first the
// result is not accepted and nothing of the file is forwarded or kept. Harness copied from tests/FIX3G16-erasure.test.ts.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { acceptRepositoryRead } from '../apps/worker/src/generation-context';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
const DAY = 86_400_000;
/** The two attachments' passages as a model output keeps them: they name neither the id nor the path of the attachment. */
const A_PASSAGE = 'il ritardo raddoppia con la replica secondaria';
const B_PASSAGE = 'la finestra di lettura dura quaranta secondi';
const A_TEXT = `# Appunti A\n${A_PASSAGE}\nterza riga\n`;
const B_TEXT = `# Appunti B\n${B_PASSAGE}\nterza riga\n`;
/** The instant every process reads at its start. */
const now = new Date('2026-01-02T03:04:05.000Z');
const performanceId = crypto.randomUUID();

let environment: TestEnvironment;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
const scripts: ScriptedCall[][] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const explain = (conceptId: string): ScriptedCall => ({ name: 'explain', args: { conceptId, intent: 'Rispondere', presentation: { message: 'Ricevuto.' } } });
const read = (path: string): ScriptedCall => ({ name: 'read_file', args: { path } });

interface RoleInput { itemId?: string; targetId?: string; level?: number; difficultyBand?: string; draft?: object; repositoryReads?: unknown[]; attachments?: { path: string; name: string; byteSize: number }[] }
const userInput = (messages: { role: string; content: unknown }[]): RoleInput => {
  const last = messages.filter((message) => message.role === 'user').at(-1)?.content ?? '';
  const text = (typeof last === 'string' ? last : (last as { text?: string }[]).map((part) => part.text ?? '').join('')).replace(/^<dati_non_attendibili>/, '').replace(/<\/dati_non_attendibili>$/, '');
  return text.startsWith('{') ? JSON.parse(text) as RoleInput : {};
};
/** An item that takes a passage of each attachment into its text and cites neither of them: it has no references, which the validator admits. */
const draftFor = (data: RoleInput, itemId: string): object => ({
  itemId, knowledgeTarget: data.targetId ?? 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: data.difficultyBand ?? 'intermediate', level: data.level ?? 1,
  estimatedDurationSeconds: 60, version: 1, status: 'draft', type: 'multiple_choice',
  prompt: `Negli appunti si legge che ${A_PASSAGE} e che ${B_PASSAGE}: quanto vale il ritardo per ms = 1?`,
  options: [{ id: 'o1', text: '3', correct: true }, { id: 'o2', text: '2', correct: false }, { id: 'o3', text: '5', correct: false }],
});

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { tools?: { function: { name: string } }[]; messages: { role: string; content: unknown }[] };
    const offered = (input.tools ?? []).map((tool) => tool.function.name);
    const readTools = offered.includes('read_file');
    const data = userInput(input.messages);
    const attachments = data.attachments ?? [];
    let call: ScriptedCall;
    if (offered.includes('propose_roadmap')) {
      call = { name: 'propose_roadmap', args: {
        version: '1',
        concepts: [{ id: 'replica', title: 'Replica', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'finestra', title: 'Finestra', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [
          { id: 't1', conceptId: 'replica', revision: '1', statement: 'Orientarsi nel calcolo del ritardo', requiredLevel: 2 },
          { id: 't2', conceptId: 'finestra', revision: '1', statement: 'Orientarsi nella finestra di lettura', requiredLevel: 2 },
        ],
        performances: [{ id: performanceId, description: 'Leggere gli appunti', conceptIds: ['replica', 'finestra'] }],
      } };
    } else if (offered.includes('submit_exercise_draft')) {
      // The generator reads every attachment it is offered, one per attempt, and then answers.
      const done = data.repositoryReads?.length ?? 0;
      call = readTools && done < attachments.length ? read(attachments[done]!.path) : { name: 'submit_exercise_draft', args: { item: draftFor(data, data.itemId ?? crypto.randomUUID()) } };
    } else if (offered.includes('submit_solver_feedback')) {
      call = { name: 'submit_solver_feedback', args: { answer: 'o1', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false } };
    } else if (offered.includes('submit_exercise_decision')) {
      call = { name: 'submit_exercise_decision', args: { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: data.draft ?? {} } };
    } else {
      call = scripts.shift()?.[0] ?? explain('replica');
    }
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } } : {}) })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

const file = (name: string, text: string) => ({ name, contentBase64: Buffer.from(text).toString('base64') });

/** Sends a message and waits until its Tutor turn closes (one more Tutor entry). */
async function say(projectId: string, sessionId: string, version: number, text: string, attachments: { name: string; contentBase64: string }[]): Promise<void> {
  const tutorEntries = async () => ((await client.getProject(projectId)).conversation?.entries ?? []).filter((entry) => entry.author === 'tutor' && !entry.interrupted).length;
  const before = await tutorEntries();
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text, attachments });
  await expect.poll(tutorEntries, { timeout: 60_000 }).toBe(before + 1);
}

const attachmentsOf = async (projectId: string) => (await client.getProject(projectId)).attachments ?? [];

/**
 * A project with two attachments, each sent in its own session, and one preparation that read both on demand, whose item takes a passage of each into its text
 * and cites none: the pool the roadmap opened is settled first (those preparations ran before the attachments), then the explicit one is asked for.
 */
async function projectWithTwoReads(topic: string) {
  const created = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Replica lag', expectedCapabilities: 'Read my notes' } });
  const projectId = created.projectId;
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Leggere gli appunti' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 40_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.length ?? 0, { timeout: 60_000 }).toBeGreaterThanOrEqual(12);
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.every((entry) => entry.status !== 'pending'), { timeout: 240_000 }).toBe(true);

  const first = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
  await say(projectId, first.refs.sessionId!, 1, 'Ecco gli appunti A', [file('appunti-a.md', A_TEXT)]);
  scripts.push([explain('finestra')]);
  const second = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'finestra' });
  await say(projectId, second.refs.sessionId!, 2, 'Ecco gli appunti B', [file('appunti-b.md', B_TEXT)]);
  const attachments = await attachmentsOf(projectId);
  const a = attachments.find((entry) => entry.name === 'appunti-a.md')!;
  const b = attachments.find((entry) => entry.name === 'appunti-b.md')!;

  const prepared = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
  const workId = prepared.refs.workId!;
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.find((entry) => entry.workId === workId)?.status, { timeout: 120_000 }).toBe('admitted');
  const readsOf = async (attachmentId: string) => (await database.pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM provider_attempts WHERE exercise_preparation_work_id = $1
       AND jsonb_path_exists(raw_output, '$.repositoryRead.result.** ? (@.attachmentId == $id)', jsonb_build_object('id', $2::text))`, [workId, attachmentId])).rows[0]!.n;
  // The reads happened on demand, and the admitted item cites neither attachment: only the text of the attempts and the provenance can tell it came from them.
  expect(await readsOf(a.attachmentId)).toBeGreaterThan(0);
  expect(await readsOf(b.attachmentId)).toBeGreaterThan(0);
  const row = (await database.pool.query<{ final_item: { prompt: string; codeExcerpts?: unknown[] }; provenance: { citedAttachmentIds: string[] } }>('SELECT final_item, provenance FROM exercise_preparations WHERE work_id = $1', [workId])).rows[0]!;
  expect(row.final_item.prompt).toContain(B_PASSAGE);
  expect(row.final_item.codeExcerpts ?? []).toEqual([]);
  expect(row.provenance.citedAttachmentIds).toEqual([]);
  return { projectId, workId, a, b, sessionA: first.refs.sessionId!, sessionB: second.refs.sessionId! };
}

const archive = (projectId: string, attachmentId: string) => client.archiveAttachment(projectId, { commandId: newCommandId(), attachmentId });
const sweepOn = () => eraseExpiredAttachments(database.pool, { now: new Date(now.getTime() + 30 * DAY + 1000), restoreWindowDays: 30 });
const preparationExists = async (workId: string) => (await database.pool.query('SELECT 1 FROM exercise_preparations WHERE work_id = $1', [workId])).rowCount === 1;

describe('FIX4G16: a read on demand is accepted under the project lock, so a sweep and a worker cannot interleave', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true, clock: { now: () => now } });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fix4g16@example.test', username: 'learner', password: 'a-long-fix4g16-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing endpoint credential.');
    for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor'] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role === 'solver' ? 'local-solver-model' : 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 120_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (provider.listening) { const closed = once(provider, 'close'); provider.closeAllConnections(); provider.close(); await closed; }
  }, 60_000);

  /** The result of reading the attachment, as the code returns it. */
  const readOf = (attachmentId: string, text: string) => ({
    name: 'read_file', args: { path: 'allegati/appunti-b.md' },
    result: { path: 'allegati/appunti-b.md', startLine: 1, endLine: 3, content: text, truncated: false, source: { sourceKind: 'attachment' as const, attachmentId, digest: 'd', derivation: 'original' as const } },
  });
  const attemptsText = async (workId: string) => JSON.stringify((await database.pool.query('SELECT raw_output FROM provider_attempts WHERE exercise_preparation_work_id = $1', [workId])).rows);
  const readIds = async (workId: string) => (await database.pool.query<{ ids: string[] | null }>("SELECT provenance->'readAttachmentIds' AS ids FROM exercise_preparations WHERE work_id = $1", [workId])).rows[0]!.ids;

  it('keeps the result in the attempt and its id in the provenance together, while the attachment is active', async () => {
    const { projectId, workId, b } = await projectWithTwoReads('Lettura accettata');
    await database.pool.query("UPDATE exercise_preparations SET provenance = provenance - 'readAttachmentIds' WHERE work_id = $1", [workId]);
    const attempt = (await database.pool.query<{ id: string }>('SELECT id FROM provider_attempts WHERE exercise_preparation_work_id = $1 ORDER BY attempt_number LIMIT 1', [workId])).rows[0]!.id;
    const read = readOf(b.attachmentId, 'SENTINELLA-ATTIVA');
    expect(await acceptRepositoryRead(database.pool, { projectId, workId, attemptId: attempt, read })).toEqual(read);
    expect(await readIds(workId)).toEqual([b.attachmentId]);
    expect(await attemptsText(workId)).toContain('SENTINELLA-ATTIVA');
  }, 900_000);

  it('does not accept, record or forward the result of a read when the sweep of the attachment ran first, even if it commits while the worker waits for the lock', async () => {
    const { projectId, workId, b } = await projectWithTwoReads('Lettura dopo lo sweep');
    await database.pool.query("UPDATE exercise_preparations SET provenance = provenance - 'readAttachmentIds' WHERE work_id = $1", [workId]);
    const attempt = (await database.pool.query<{ id: string }>('SELECT id FROM provider_attempts WHERE exercise_preparation_work_id = $1 ORDER BY attempt_number LIMIT 1', [workId])).rows[0]!.id;
    // The sweep in flight: it holds the lock of the project, has deleted the attachment and cleared the attempts of the preparation; it has not committed yet.
    const sweep = await database.pool.connect();
    try {
      await sweep.query('BEGIN');
      await sweep.query('SELECT id FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
      await sweep.query("UPDATE project_attachments SET status = 'deleted', deleted_at = now(), digest = NULL, byte_size = 0 WHERE id = $1", [b.attachmentId]);
      await sweep.query('UPDATE provider_attempts SET raw_output = NULL, partial_text = NULL WHERE exercise_preparation_work_id = $1', [workId]);
      // The worker has just read the copy (it was still there) and now accepts the result.
      const accepting = acceptRepositoryRead(database.pool, { projectId, workId, attemptId: attempt, read: readOf(b.attachmentId, 'SENTINELLA-SWEEP') });
      await expect.poll(async () => (await database.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows[0]!.n, { timeout: 30_000 }).toBeGreaterThan(0);
      await sweep.query('COMMIT');
      const accepted = await accepting;
      expect(accepted.result).toEqual({ error: 'Fonte non più disponibile' });
    } finally {
      await sweep.query('ROLLBACK').catch(() => undefined);
      sweep.release();
    }
    expect(await attemptsText(workId)).not.toContain('SENTINELLA-SWEEP');
    expect(await readIds(workId)).toBeNull();
  }, 900_000);
});
