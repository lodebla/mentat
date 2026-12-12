// G16: thirty days after archiving, the content of an attachment is really erased and the pedagogical history stays. Where the content of an
// erased attachment lives, checked on every table of the database; what the erasure reaches (the technical copies found by where they came
// from: the turn that read the file, the preparation whose provenance names it, the reads on demand recorded as ids); the lock order against
// the other erasures of the account; the read on demand accepted under the project lock the sweep takes.
// Real Postgres, web and worker. The sweep (`eraseExpiredAttachments`) is called in process with the clock moved, never through a restart,
// so every test shares one environment; the sweep erases every expired attachment of the database, so each test that archives a file
// erases it before it ends (the `erased` lists below are exact). tests/G15-acceptance.test.ts covers the sweep the worker runs at its start.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { acceptRepositoryRead } from '../apps/worker/src/generation-context';
import { applyTechnicalRetention, createDatabase, eraseExpiredAttachments, eraseTargetedObject, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
const NOTE_MARKER = 'appuntoRitardo_77e1';
const NOTE_TEXT = `# Appunti\nil ritardo vale ms * 3 (${NOTE_MARKER})\nterza riga\n`;
const DAY = 86_400_000;
/** The tables that keep the text of an erased file because they are the learner's history (messages with their citations, shown or retired items, evidences, public events). */
const HISTORY_TABLES = ['exercise_administrations', 'exercise_preparations', 'project_events', 'tutor_entries'];
/** The instant every process reads at its start. */
const now = new Date('2026-01-02T03:04:05.000Z');
const performanceId = crypto.randomUUID();
/** A passage of the file as a withdrawn draft or an output of the model keeps it: it names neither the id nor the path of the attachment. */
const PASSAGE = 'il ritardo vale tre volte i millisecondi misurati';
/** The text of the file whose erasure the Tutor context must show as a placeholder, and the sentinel of the message asking about it. */
const ERASED_MARKER = 'appuntoCancellato_5c1e';
const ERASED_TEXT = `# Appunti\n${ERASED_MARKER}\n`;
const PLACEHOLDER_SENTINEL = 'segnaposto_q8w2';
/** The bytes two projects of the account share, used by nobody else in the database. */
const OWNERS_TEXT = '# Appunti condivisi\nproprietari_7d3a\n';
/** The projects of the two-reads tests name this in their performance and target statements: the fake provider answers them as such. */
const TWO_READS = 'dueLetture_c3f9';
/** The two attachments' passages as a model output keeps them: they name neither the id nor the path of the attachment. */
const A_PASSAGE = 'il ritardo raddoppia con la replica secondaria';
const B_PASSAGE = 'la finestra di lettura dura quaranta secondi';
const A_TEXT = `# Appunti A\n${A_PASSAGE}\nterza riga\n`;
const B_TEXT = `# Appunti B\n${B_PASSAGE}\nterza riga\n`;
/** The message that brings the second attachment, in the session on the node «finestra». */
const SESSION_B_TEXT = 'Ecco gli appunti B';

let environment: TestEnvironment;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
const scripts: ScriptedCall[][] = [];
/** Every provider request body that reached the Tutor, in order. */
const tutorRequests: string[] = [];
/** While positive and no scripted call is left, the Tutor endpoint answers 503 (a provider outage), one per request. */
let tutorOutages = 0;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const explain = (conceptId: string, presentation: object = { message: 'Ricevuto.' }): ScriptedCall => ({ name: 'explain', args: { conceptId, intent: 'Rispondere', presentation } });
const read = (path: string, extra: object = {}): ScriptedCall => ({ name: 'read_file', args: { path, ...extra } });

interface RoleInput { itemId?: string; targetId?: string; level?: number; difficultyBand?: string; draft?: object; repositoryReads?: unknown[]; attachments?: { path: string; name: string; byteSize: number }[] }
const userInput = (messages: { role: string; content: unknown }[]): RoleInput => {
  const last = messages.filter((message) => message.role === 'user').at(-1)?.content ?? '';
  const text = (typeof last === 'string' ? last : (last as { text?: string }[]).map((part) => part.text ?? '').join('')).replace(/^<dati_non_attendibili>/, '').replace(/<\/dati_non_attendibili>$/, '');
  if (!text.startsWith('{')) return {};
  return JSON.parse(text) as RoleInput;
};
const common = (data: RoleInput, itemId: string) => ({ itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: data.difficultyBand ?? 'intermediate',
  level: data.level ?? 1, estimatedDurationSeconds: 60, version: 1, status: 'draft' });
/** Level 1 asks with options; level 2 (after a level-1 pass) admits none: the same question becomes a completion to fill in. */
const draftFor = (data: RoleInput, itemId: string): object => {
  const question = data.attachments?.length
    ? { prompt: 'Secondo l’appunto citato, per che fattore si moltiplica il ritardo?', codeRefs: [{ path: data.attachments[0]!.path, startLine: 2, endLine: 2 }] }
    : { prompt: 'Quanto vale il ritardo per ms = 1?' };
  return data.level === 2
    ? { ...common(data, itemId), ...question, type: 'completion', ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['3'] }] }
    : { ...common(data, itemId), ...question, type: 'multiple_choice', options: [{ id: 'o1', text: '3', correct: true }, { id: 'o2', text: '2', correct: false }, { id: 'o3', text: '5', correct: false }] };
};
/** Two-reads projects: an item that takes a passage of each attachment into its text and cites neither of them: it has no references, which the validator admits. */
const twoReadsDraft = (data: RoleInput, itemId: string): object => ({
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
    const twoReads = body.includes(TWO_READS);
    let call: ScriptedCall;
    if (offered.includes('propose_roadmap')) {
      call = twoReads
        ? { name: 'propose_roadmap', args: {
          version: '1',
          concepts: [{ id: 'replica', title: 'Replica', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'finestra', title: 'Finestra', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [
            { id: 't1', conceptId: 'replica', revision: '1', statement: `Orientarsi nel calcolo del ritardo (${TWO_READS})`, requiredLevel: 2 },
            { id: 't2', conceptId: 'finestra', revision: '1', statement: `Orientarsi nella finestra di lettura (${TWO_READS})`, requiredLevel: 2 },
          ],
          performances: [{ id: performanceId, description: `Leggere gli appunti A e B (${TWO_READS})`, conceptIds: ['replica', 'finestra'] }],
        } }
        : { name: 'propose_roadmap', args: {
          version: '1', concepts: [{ id: 'replica', title: 'Replica', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'replica', revision: '1', statement: 'Orientarsi nel calcolo del ritardo', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Leggere gli appunti', conceptIds: ['replica'] }],
        } };
    } else if (offered.includes('submit_exercise_draft')) {
      const itemId = data.itemId ?? crypto.randomUUID();
      if (twoReads) {
        // The generator of a two-reads project reads every attachment it is offered, one per attempt, and then answers.
        const attachments = data.attachments ?? [];
        const done = data.repositoryReads?.length ?? 0;
        call = readTools && done < attachments.length ? read(attachments[done]!.path) : { name: 'submit_exercise_draft', args: { item: twoReadsDraft(data, itemId) } };
      } else {
        call = readTools && data.attachments?.length && !data.repositoryReads?.length ? read(data.attachments[0]!.path) : { name: 'submit_exercise_draft', args: { item: draftFor(data, itemId) } };
      }
    } else if (offered.includes('submit_solver_feedback')) {
      call = !twoReads && readTools && data.attachments?.length && !data.repositoryReads?.length ? { name: 'list_files', args: { path: '' } }
        : { name: 'submit_solver_feedback', args: { answer: 'o1', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false } };
    } else if (offered.includes('submit_exercise_decision')) {
      call = { name: 'submit_exercise_decision', args: { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: data.draft ?? {} } };
    } else {
      tutorRequests.push(body);
      if (scripts.length === 0 && tutorOutages > 0) {
        tutorOutages--;
        response.writeHead(503, { 'content-type': 'application/json' });
        response.end('{"error":"outage"}');
        return;
      }
      // The turn that answers the second attachment of a two-reads project is in the session on «finestra». The return turn after an
      // outcome (TAUGHT, its context carries the fact `"tipo":"esito_esercizio"`) comments with a question: an explanation would count in
      // the series of explanations and leave the learner's next question without one.
      const conceptId = body.includes(SESSION_B_TEXT) ? 'finestra' : 'replica';
      call = scripts.shift()?.[0] ?? (body.includes('\\"tipo\\":\\"esito_esercizio\\"')
        ? { name: 'ask', args: { conceptId, intent: 'Commentare', presentation: { message: 'Come ti è sembrato?' }, response: { kind: 'free_text' } } }
        : explain(conceptId));
    }
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } } : {}) })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

const file = (name: string, text: string) => ({ name, contentBase64: Buffer.from(text).toString('base64') });

/** No Tutor turn of the project is in flight (a scripted step pushed now is taken by the next message, not by a turn still running). */
async function tutorSettled(projectId: string): Promise<void> {
  await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 120_000 }).not.toBe('responding');
}

/** Sends a message and waits until its Tutor turn closes (one more Tutor entry, no turn in flight). */
async function say(projectId: string, sessionId: string, version: number, text: string, attachments?: { name: string; contentBase64: string }[]): Promise<void> {
  const tutorEntries = async () => ((await client.getProject(projectId)).conversation?.entries ?? []).filter((entry) => entry.author === 'tutor' && !entry.interrupted).length;
  const before = await tutorEntries();
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text, ...(attachments ? { attachments } : {}) });
  await expect.poll(tutorEntries, { timeout: 120_000 }).toBe(before + 1);
  await tutorSettled(projectId);
}

async function approvedProject(topic: string, performance = 'Leggere gli appunti'): Promise<string> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Replica lag', expectedCapabilities: 'Read my notes' } });
  const projectId = project.projectId;
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: performance }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 120_000 }).toBe('proposed');
  const proposed = await client.getProject(projectId);
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  return projectId;
}

async function settledPreparations(projectId: string, atLeast = 1) {
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.length ?? 0, { timeout: 60_000 }).toBeGreaterThanOrEqual(atLeast);
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.every((entry) => entry.status !== 'pending'), { timeout: 120_000 }).toBe(true);
  return (await client.getProject(projectId)).exercisePreparations ?? [];
}

/** Answers and closes an exercise, then waits for the Tutor turn its evaluation starts in the session, if any. */
async function closeEasy(projectId: string, exerciseId: string): Promise<void> {
  const response = (await client.getExercise(projectId, exerciseId)).item?.type === 'completion'
    ? { type: 'completion' as const, answers: [{ spaceId: 's1', value: '3' }] }
    : { type: 'multiple_choice' as const, selectedOptionIds: ['o1'] };
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response } });
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 120_000 }).toBe('evaluated');
  await tutorSettled(projectId);
}

const attachmentsOf = async (projectId: string) => (await client.getProject(projectId)).attachments ?? [];
const archive = (projectId: string, attachmentId: string) => client.archiveAttachment(projectId, { commandId: newCommandId(), attachmentId });
/** The sweep, `days` days (and a second) after the archiving instant. */
const sweep = (days = 30, pool: Pool = database.pool) => eraseExpiredAttachments(pool, { now: new Date(now.getTime() + days * DAY + 1000), restoreWindowDays: 30 });

describe('G16: thirty days after archiving, the attachment content is really erased wherever it was copied, the pedagogical history stays', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true, clock: { now: () => now } });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g16@example.test', username: 'learner', password: 'a-long-g16-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing endpoint credential.');
    for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor'] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role === 'solver' ? 'local-solver-model' : 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 120_000);

  beforeEach(() => {
    scripts.length = 0;
    tutorOutages = 0;
  });

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (provider.listening) { const closed = once(provider, 'close'); provider.closeAllConnections(); provider.close(); await closed; }
  }, 60_000);

  /** A project whose pool holds items citing an attachment; `opened` is an administered, unanswered exercise citing it. */
  async function citedAttachment(topic: string) {
    const projectId = await approvedProject(topic);
    const initial = await settledPreparations(projectId);
    const administer = () => administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    // The level-1 pass moves the target to level 2, whose band starts over from the pool the approval prepared; an easy pass there asks the harder band.
    await closeEasy(projectId, await administer());
    await closeEasy(projectId, await administer());
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    await say(projectId, session.refs.sessionId!, 1, 'Ecco i miei appunti', [file('appunti.md', NOTE_TEXT)]);
    const attachment = (await client.getProject(projectId)).attachments![0]!;
    const second = await administer();
    await settledPreparations(projectId, initial.length + 1);
    await closeEasy(projectId, second);
    const opened = await administer();
    expect((await client.getExercise(projectId, opened)).item?.codeExcerpts).toMatchObject([{ source: { attachmentId: attachment.attachmentId } }]);
    await settledPreparations(projectId);
    return { projectId, attachment, opened };
  }

  /** A project with an attachment sent in its active session, after the pool the approval opened has settled. */
  async function readingProject(topic: string) {
    const projectId = await approvedProject(topic);
    await settledPreparations(projectId);
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    const sessionId = session.refs.sessionId!;
    await say(projectId, sessionId, 1, 'Ecco i miei appunti', [file('appunti.md', NOTE_TEXT)]);
    const attachment = (await attachmentsOf(projectId))[0]!;
    return { projectId, sessionId, attachment };
  }

  const restore = (projectId: string, attachmentId: string, commandId = newCommandId()) => authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/restore_attachment`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId, attachmentId }),
  });

  /** Every table of the database whose rows, cast to text, hold the marker; the bytes of the stored copies are looked for apart. */
  async function tablesHolding(marker: string): Promise<string[]> {
    const tables = await database.pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1");
    const hits: string[] = [];
    for (const { table_name: table } of tables.rows) {
      const found = await database.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${table}" t WHERE t::text LIKE $1`, [`%${marker}%`]);
      if (found.rows[0]!.n > 0) hits.push(table);
    }
    const copies = await database.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM repository_contents WHERE position(convert_to($1, \'UTF8\') in content) > 0', [marker]);
    if (copies.rows[0]!.n > 0) hits.push('repository_contents');
    return hits;
  }

  // First of the file: it scans every table of the database for the marker, before any other test leaves it anywhere.
  it('leaves the text of the file only where the learner history keeps it, and nowhere that can be read as a source', async () => {
    const { projectId, attachment, opened } = await citedAttachment('Dove finisce il contenuto');
    await closeEasy(projectId, opened);
    const sessionId = (await client.getProject(projectId)).focus.activeSessionId!;
    scripts.push([explain('replica', { message: 'Guarda la nota.', codeRefs: [{ path: 'allegati/appunti.md', startLine: 2, endLine: 2 }] })]);
    await say(projectId, sessionId, 1, 'Mostrami la nota');
    // A Tutor turn that read the node (its recent evidence carries the excerpt) and then failed keeps that read for its retry.
    scripts.push([{ name: 'read_node', args: { conceptId: 'replica' } }]);
    tutorOutages = 2;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Leggi il nodo' });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 120_000 }).toBe('failed');
    // A summary made while the file was active. Summaries are written by a provider call after many entries: this one is seeded with the columns the real ones have.
    const account = (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [projectId])).rows[0]!.account_id;
    await database.pool.query(
      `INSERT INTO context_summaries (id, account_id, project_id, session_id, kind, text, first_seq, covered_seq, source_entry_ids, attachment_ids, created_at)
       VALUES ($1, $2, $3, NULL, 'chat', $4, 1, 1, '{}', ARRAY[$5]::uuid[], $6)`, [crypto.randomUUID(), account, projectId, `Riassunto: ${NOTE_MARKER}`, attachment.attachmentId, now]);
    await archive(projectId, attachment.attachmentId);
    await settledPreparations(projectId);
    const before = await tablesHolding(NOTE_MARKER);
    for (const table of ['context_summaries', 'repository_contents']) expect(before).toContain(table);
    expect(before).toContain('tutor_turns');

    expect((await sweep(30)).erased).toEqual([attachment.attachmentId]);
    // What remains is the learner's history: the messages and their citations, the items shown or retired, the answers and evidences, the public events.
    expect((await tablesHolding(NOTE_MARKER)).sort()).toEqual(HISTORY_TABLES);
    expect((await database.pool.query('SELECT 1 FROM tutor_turns WHERE project_id = $1 AND confirmed_reads::text LIKE $2', [projectId, `%${NOTE_MARKER}%`])).rowCount).toBe(0);
    expect((await database.pool.query("SELECT status, digest, byte_size, deleted_at FROM project_attachments WHERE id = $1", [attachment.attachmentId])).rows[0]).toMatchObject({ status: 'deleted', digest: null, byte_size: 0, deleted_at: new Date(now.getTime() + 30 * DAY + 1000) });
    expect((await database.pool.query("SELECT 1 FROM deletion_events WHERE object_type = 'attachment' AND object_id = $1", [attachment.attachmentId])).rowCount).toBe(1);
    // Once is enough: the next pass finds nothing, and the register still has one line.
    expect((await sweep(31)).erased).toEqual([]);
  }, 900_000);

  it('keeps the bytes while another active file of the account still has them, erases the file that expired, and refuses its restore', async () => {
    const projectId = await approvedProject('Stessi byte');
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    await say(projectId, session.refs.sessionId!, 1, 'Due copie', [file('vecchio.md', NOTE_TEXT), file('attivo.md', NOTE_TEXT)]);
    const all = await attachmentsOf(projectId);
    const old = all.find((entry) => entry.name === 'vecchio.md')!;
    const active = all.find((entry) => entry.name === 'attivo.md')!;
    await archive(projectId, old.attachmentId);
    expect((await sweep(30)).erased).toEqual([old.attachmentId]);

    expect(await (await authenticatedFetch(`${environment.baseUrl}${active.contentUrl}`)).text()).toBe(NOTE_TEXT);
    expect((await authenticatedFetch(`${environment.baseUrl}${old.contentUrl}`)).status).toBeGreaterThanOrEqual(400);
    const refused = await restore(projectId, old.attachmentId);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ conflictType: 'attachment_deleted' });
    const view = (await attachmentsOf(projectId)).find((entry) => entry.attachmentId === old.attachmentId)!;
    expect(view).toMatchObject({ name: 'vecchio.md', status: 'deleted', deletedAt: new Date(now.getTime() + 30 * DAY + 1000).toISOString(), byteSize: 0 });
    expect(view).not.toHaveProperty('source');
    expect(view).not.toHaveProperty('contentUrl');
  }, 600_000);

  it('does not erase an attachment on the last day of its window, nor an active one', async () => {
    const projectId = await approvedProject('Ultimo giorno');
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    await say(projectId, session.refs.sessionId!, 1, 'Due file', [file('limite.md', 'limite\n'), file('attivo.md', 'attivo\n')]);
    const limit = (await attachmentsOf(projectId)).find((entry) => entry.name === 'limite.md')!;
    await archive(projectId, limit.attachmentId);
    // Exactly thirty days: the restore is still accepted at this instant (G15), so the sweep must not take it.
    expect((await eraseExpiredAttachments(database.pool, { now: new Date(now.getTime() + 30 * DAY), restoreWindowDays: 30 })).erased).toEqual([]);
    expect((await attachmentsOf(projectId)).map((entry) => [entry.name, entry.status])).toEqual([['limite.md', 'archived'], ['attivo.md', 'active']]);
    expect((await eraseExpiredAttachments(database.pool, { now: new Date(now.getTime() + 30 * DAY + 1), restoreWindowDays: 30 })).erased).toEqual([limit.attachmentId]);
    expect((await attachmentsOf(projectId)).map((entry) => [entry.name, entry.status])).toEqual([['limite.md', 'deleted'], ['attivo.md', 'active']]);
  }, 600_000);

  it('gives the next Tutor turn a placeholder for an erased attachment, never its content', async () => {
    const projectId = await approvedProject('Segnaposto del Tutor');
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    const sessionId = session.refs.sessionId!;
    await say(projectId, sessionId, 1, 'Ecco gli appunti da cancellare', [file('cancellare.md', ERASED_TEXT)]);
    const attachment = (await attachmentsOf(projectId))[0]!;
    await archive(projectId, attachment.attachmentId);
    expect((await sweep(30)).erased).toEqual([attachment.attachmentId]);
    const mark = tutorRequests.length;
    await say(projectId, sessionId, 1, `Cosa dicevano i miei appunti? ${PLACEHOLDER_SENTINEL}`);
    const next = tutorRequests.slice(mark).filter((body) => body.includes(PLACEHOLDER_SENTINEL));
    expect(next.length).toBeGreaterThan(0);
    expect(next.join('\n')).not.toContain(ERASED_MARKER);
    expect(next.join('\n')).toMatch(/cancellat/i);
  }, 600_000);

  /** A pool whose connections run `before` ahead of every statement: it can hold a transaction at a statement until the other one has got somewhere. */
  function observed(before: (sql: string, values: readonly unknown[]) => Promise<void>): Pool {
    const wrap = (target: PoolClient): PoolClient => new Proxy(target, {
      get(connection, property) {
        if (property === 'query') {
          return async (...args: unknown[]) => {
            if (typeof args[0] === 'string') await before(args[0], Array.isArray(args[1]) ? args[1] : []);
            return Reflect.apply(Reflect.get(connection, 'query'), connection, args);
          };
        }
        const value = Reflect.get(connection, property);
        return typeof value === 'function' ? value.bind(connection) : value;
      },
    });
    return new Proxy(database.pool, {
      get(target, property) {
        if (property === 'connect') return async () => wrap(await target.connect());
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  it('does not deadlock when the sweep of an attachment and the erasure of another project of the account meet on a turn that carries a history label', async () => {
    const { projectId, sessionId, attachment } = await readingProject('Sweep e cancellazione');
    scripts.push([read('allegati/appunti.md')]);
    tutorOutages = 2;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Leggi e spiega' });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 120_000 }).toBe('failed');
    // The turn that read the file also announced a reading of another conversation: the erasure of any project of the account rewrites it.
    const reading = await database.pool.query<{ id: string }>('SELECT id FROM tutor_turns WHERE session_id = $1 AND confirmed_reads::text LIKE $2', [sessionId, `%${attachment.attachmentId}%`]);
    expect(reading.rows).toHaveLength(1);
    await database.pool.query("UPDATE tutor_turns SET read_sources = read_sources || '[\"storico:Altro progetto\"]'::jsonb WHERE id = $1", [reading.rows[0]!.id]);
    const other = await approvedProject('Progetto da cancellare');
    await archive(projectId, attachment.attachmentId);

    const sweepAtTurns = Promise.withResolvers<void>();
    const eraseAtAccountLock = Promise.withResolvers<void>();
    // The sweep stops once it has the lock of the contents and the project, just before it rewrites the turns; the erasure goes on until it asks for the lock of the account.
    // The 15 s bound is reached only if the erasure never asks for that lock (a lock order that blocks it earlier): the sweep then goes on and the deadlock, if any, fails the test.
    const sweeping = observed(async (sql) => {
      if (!sql.includes("UPDATE tutor_turns SET confirmed_reads = '[]'")) return;
      sweepAtTurns.resolve();
      await Promise.race([eraseAtAccountLock.promise, delay(15_000)]);
    });
    const erasing = observed(async (sql, values) => {
      if (sql.includes('pg_advisory_xact_lock') && String(values[0]).startsWith('mentat.contents.')) eraseAtAccountLock.resolve();
    });
    const swept = sweep(30, sweeping);
    await sweepAtTurns.promise;
    const erasure = eraseTargetedObject(erasing, { objectType: 'project', objectId: other, now });
    const settled = await Promise.allSettled([swept, erasure]);
    expect(settled.map((entry) => entry.status === 'rejected' ? String(entry.reason) : entry.status)).toEqual(['fulfilled', 'fulfilled']);
    expect((await attachmentsOf(projectId)).find((entry) => entry.attachmentId === attachment.attachmentId)?.status).toBe('deleted');
    expect((await database.pool.query('SELECT 1 FROM projects WHERE id = $1', [other])).rowCount).toBe(0);
  }, 600_000);

  it('erases what a generator read on demand: the attempts after the one that read the file, whose text names neither its id nor a citation of it', async () => {
    const { projectId, attachment } = await readingProject('Letture del generatore');
    const preparations = await database.pool.query<{ work_id: string }>('SELECT p.work_id FROM exercise_preparations p WHERE p.project_id = $1 AND (SELECT count(*) FROM provider_attempts a WHERE a.exercise_preparation_work_id = p.work_id) >= 2 ORDER BY p.work_id', [projectId]);
    expect(preparations.rows.length).toBeGreaterThanOrEqual(2);
    const [reader, control] = preparations.rows.map((row) => row.work_id) as [string, string];
    expect((await database.pool.query('SELECT 1 FROM exercise_preparations WHERE work_id = $1 AND provenance::text LIKE $2', [reader, `%${attachment.attachmentId}%`])).rowCount).toBe(0);
    const attempts = async (workId: string) => (await database.pool.query<{ id: string; raw_output: unknown }>('SELECT id, raw_output FROM provider_attempts WHERE exercise_preparation_work_id = $1 ORDER BY attempt_number', [workId])).rows;
    const [first, ...later] = await attempts(reader);
    // What the worker keeps when a generator reads the attachment: the read, in the output of the attempt that asked for it; then what the next attempt answered, with the passage.
    const result = { path: 'allegati/appunti.md', startLine: 1, endLine: 3, content: NOTE_TEXT, truncated: false, source: { sourceKind: 'attachment', attachmentId: attachment.attachmentId, digest: 'a'.repeat(64), derivation: 'original' } };
    await database.pool.query("UPDATE provider_attempts SET raw_output = COALESCE(raw_output, '{}'::jsonb) || $2::jsonb WHERE id = $1", [first!.id, JSON.stringify({ repositoryRead: { name: 'read_file', args: { path: 'allegati/appunti.md' }, result } })]);
    // And the id of what it read, in the provenance: the attempts do not last, the sweep of another file and retention clear them.
    await database.pool.query("UPDATE exercise_preparations SET provenance = COALESCE(provenance, '{}'::jsonb) || jsonb_build_object('readAttachmentIds', jsonb_build_array($2::text)) WHERE work_id = $1", [reader, attachment.attachmentId]);
    await database.pool.query('UPDATE provider_attempts SET raw_output = to_jsonb($2::text), partial_text = $3 WHERE id = ANY($1::uuid[])', [later.map((entry) => entry.id), `Dal file allegati/appunti.md: ${PASSAGE}`, PASSAGE]);
    await database.pool.query('UPDATE provider_attempts SET raw_output = to_jsonb($2::text) WHERE exercise_preparation_work_id = $1', [control, `Un altro passaggio: ${PASSAGE}`]);
    await archive(projectId, attachment.attachmentId);
    expect((await sweep()).erased).toEqual([attachment.attachmentId]);
    const left = await attempts(reader);
    expect(left.length).toBeGreaterThan(1);
    expect(left.every((entry) => entry.raw_output === null)).toBe(true);
    expect((await database.pool.query('SELECT count(*)::int AS n FROM provider_attempts WHERE exercise_preparation_work_id = $1 AND partial_text IS NOT NULL', [reader])).rows[0]).toEqual({ n: 0 });
    // A preparation that did not read the file keeps its own outputs.
    const kept = await attempts(control);
    expect(kept.every((entry) => entry.raw_output === `Un altro passaggio: ${PASSAGE}`)).toBe(true);
  }, 900_000);

  it('does not take a search for the id of the file, in another file, for a read of it: the turn keeps its saved action; a search that hit the file is still erased', async () => {
    const { projectId, sessionId, attachment } = await readingProject('Ricerca dell\'identificatore');
    const unrelated = (await database.pool.query<{ id: string }>('SELECT id FROM tutor_turns WHERE session_id = $1', [sessionId])).rows[0]!.id;
    const action = { action: 'explain', args: { conceptId: 'replica', intent: 'Rispondere', presentation: { message: 'Azione salvata.' } } };
    // The Tutor searched the id of the attachment in an active file and found nothing: the label of the search carries the id, the result has no hit.
    await database.pool.query('UPDATE tutor_turns SET confirmed_reads = $2::jsonb WHERE id = $1', [unrelated, JSON.stringify([{ conceptId: `repository:Ricerca ${attachment.attachmentId}`, result: { results: [] } }])]);
    await database.pool.query('UPDATE provider_attempts SET raw_output = $2::jsonb, partial_text = $3 WHERE tutor_turn_id = $1', [unrelated, JSON.stringify(action), 'bozza del turno estraneo']);
    // Another turn whose search hit a line of the file: the hit names the attachment in its source.
    scripts.push([{ name: 'search_code', args: { query: NOTE_MARKER } }]);
    tutorOutages = 2;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Cerca nel file' });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 120_000 }).toBe('failed');
    const searching = (await database.pool.query<{ id: string }>('SELECT id FROM tutor_turns WHERE session_id = $1 AND id <> $2 AND confirmed_reads::text LIKE $3', [sessionId, unrelated, `%${attachment.attachmentId}%`])).rows;
    expect(searching).toHaveLength(1);
    await database.pool.query('UPDATE provider_attempts SET partial_text = $2 WHERE tutor_turn_id = $1', [searching[0]!.id, PASSAGE]);
    await archive(projectId, attachment.attachmentId);
    expect((await sweep()).erased).toEqual([attachment.attachmentId]);

    const kept = await database.pool.query<{ raw_output: unknown; partial_text: string | null }>('SELECT raw_output, partial_text FROM provider_attempts WHERE tutor_turn_id = $1', [unrelated]);
    expect(kept.rows.length).toBeGreaterThan(0);
    expect(kept.rows).toEqual(kept.rows.map(() => ({ raw_output: action, partial_text: 'bozza del turno estraneo' })));
    expect((await database.pool.query<{ confirmed_reads: unknown[] }>('SELECT confirmed_reads FROM tutor_turns WHERE id = $1', [unrelated])).rows[0]!.confirmed_reads).toHaveLength(1);
    const erased = await database.pool.query<{ partial_text: string | null }>('SELECT partial_text FROM provider_attempts WHERE tutor_turn_id = $1', [searching[0]!.id]);
    expect(erased.rows.length).toBeGreaterThan(0);
    expect(erased.rows.every((row) => row.partial_text === null)).toBe(true);
    expect((await database.pool.query<{ confirmed_reads: unknown[] }>('SELECT confirmed_reads FROM tutor_turns WHERE id = $1', [searching[0]!.id])).rows[0]!.confirmed_reads).toHaveLength(0);
  }, 600_000);

  it('erases the provisional text and the output of a Tutor turn that read the file, whatever they say, and leaves the turns that did not', async () => {
    const { projectId, sessionId, attachment } = await readingProject('Tentativi del Tutor');
    // A turn that reads the attachment and then fails: the read stays with it, for the retry.
    scripts.push([read('allegati/appunti.md')]);
    tutorOutages = 2;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Leggi e spiega' });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 120_000 }).toBe('failed');
    const turns = await database.pool.query<{ id: string; reads: boolean }>('SELECT id, confirmed_reads::text LIKE $2 AS reads FROM tutor_turns WHERE session_id = $1', [sessionId, `%${attachment.attachmentId}%`]);
    const reading = turns.rows.filter((turn) => turn.reads).map((turn) => turn.id);
    const others = turns.rows.filter((turn) => !turn.reads).map((turn) => turn.id);
    expect(reading).toHaveLength(1);
    expect(others.length).toBeGreaterThan(0);
    // What a withdrawn draft of the model keeps: a passage of the file, in words that name neither its id nor its path. The other turns keep drafts of their own.
    await database.pool.query('UPDATE provider_attempts SET partial_text = $2 || id::text, partial_text_at = $3 WHERE tutor_turn_id = ANY($1::uuid[])', [reading, PASSAGE, now]);
    await database.pool.query("UPDATE provider_attempts SET partial_text = 'bozza di un altro turno', partial_text_at = $2 WHERE tutor_turn_id = ANY($1::uuid[])", [others, now]);
    await archive(projectId, attachment.attachmentId);
    const attempts = async (turnIds: string[]) => (await database.pool.query<{ partial_text: string | null }>('SELECT partial_text FROM provider_attempts WHERE tutor_turn_id = ANY($1::uuid[])', [turnIds])).rows;
    expect((await attempts(reading)).length).toBeGreaterThan(0);
    expect((await attempts(reading)).every((row) => row.partial_text?.startsWith(PASSAGE))).toBe(true);
    expect((await attempts(others)).length).toBeGreaterThan(0);

    expect((await sweep()).erased).toEqual([attachment.attachmentId]);
    // The criterion is the read, not the project: a turn that did not read the file keeps its own drafts.
    expect((await attempts(reading)).every((row) => row.partial_text === null)).toBe(true);
    expect((await attempts(others)).every((row) => row.partial_text === 'bozza di un altro turno')).toBe(true);
  }, 600_000);

  it('erases the model outputs of a preparation whose provenance names the file, and keeps those of the preparations that did not use it', async () => {
    const { projectId, attachment } = await citedAttachment('Tentativi dei generatori');
    const preparations = await database.pool.query<{ work_id: string; cites: boolean }>(
      'SELECT work_id, provenance::text LIKE $2 AS cites FROM exercise_preparations WHERE project_id = $1 AND provenance IS NOT NULL', [projectId, `%${attachment.attachmentId}%`]);
    expect(preparations.rows.some((row) => row.cites)).toBe(true);
    expect(preparations.rows.some((row) => !row.cites)).toBe(true);
    // The attempts of every preparation hold a model output that says nothing of where it came from.
    await database.pool.query("UPDATE provider_attempts SET raw_output = to_jsonb('uscita ' || id::text || ' ' || $2::text), partial_text = $2 WHERE exercise_preparation_work_id = ANY($1::uuid[])", [preparations.rows.map((row) => row.work_id), PASSAGE]);
    const held = async (cites: boolean) => (await database.pool.query<{ raw_output: unknown; partial_text: string | null }>(
      'SELECT raw_output, partial_text FROM provider_attempts WHERE exercise_preparation_work_id = ANY($1::uuid[])', [preparations.rows.filter((row) => row.cites === cites).map((row) => row.work_id)])).rows;
    expect((await held(true)).length).toBeGreaterThan(0);
    await archive(projectId, attachment.attachmentId);
    expect((await sweep()).erased).toEqual([attachment.attachmentId]);
    expect((await held(true)).every((row) => row.raw_output === null && row.partial_text === null)).toBe(true);
    const kept = await held(false);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.every((row) => row.raw_output !== null && row.partial_text === PASSAGE)).toBe(true);
  }, 900_000);

  /**
   * A pool whose connections stop before collecting the unreferenced contents until the other transaction has got there too, or is
   * waiting for a lock (the per-account serialisation keeps it out); the bound only guards against a hang.
   */
  function meeting(): Pool {
    const backends: number[] = [];
    let arrived = 0;
    let met = false;
    const otherWaitsForALock = async (own: number) => (await database.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid = ANY($1::int[]) AND pid <> $2",
      [backends, own])).rows[0]!.n > 0;
    const wrap = (target: PoolClient, backend: number): PoolClient => new Proxy(target, {
      get(connection, property) {
        if (property === 'query') {
          return async (...args: unknown[]) => {
            if (typeof args[0] === 'string' && args[0].includes('DELETE FROM repository_contents')) {
              arrived += 1;
              if (arrived === 2) met = true;
              const deadline = Date.now() + 60_000;
              while (!met && Date.now() < deadline && !(await otherWaitsForALock(backend))) await delay(50);
            }
            return Reflect.apply(Reflect.get(connection, 'query'), connection, args);
          };
        }
        const value = Reflect.get(connection, property);
        return typeof value === 'function' ? value.bind(connection) : value;
      },
    });
    return new Proxy(database.pool, {
      get(target, property) {
        if (property === 'connect') {
          return async () => {
            const connection = await target.connect();
            const backend = (await connection.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
            backends.push(backend);
            return wrap(connection, backend);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  it('does not leave an orphaned shared copy when the last two owners, in two projects of one account, are erased at the same time', async () => {
    const owned: string[] = [];
    for (const topic of ['Proprietario A', 'Proprietario B']) {
      const projectId = await approvedProject(topic);
      const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
      await say(projectId, session.refs.sessionId!, 1, 'Gli stessi appunti', [file('appunti.md', OWNERS_TEXT)]);
      owned.push(projectId);
    }
    const [first, second] = owned as [string, string];
    const old = (await attachmentsOf(first))[0]!;
    expect(old.source?.digest).toBe((await attachmentsOf(second))[0]!.source?.digest);
    await archive(first, old.attachmentId);
    const pool = meeting();
    // One sweep erases the expired attachment of the first project; the erasure of the second project removes the other owner of the same bytes.
    const [swept] = await Promise.all([sweep(30, pool), eraseTargetedObject(pool, { objectType: 'project', objectId: second, now })]);
    expect(swept.erased).toEqual([old.attachmentId]);
    const stored = await database.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM repository_contents WHERE digest = $1', [old.source!.digest]);
    const owners = await database.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM project_attachments WHERE digest = $1 AND status <> 'deleted'", [old.source!.digest]);
    expect(owners.rows[0]!.n).toBe(0);
    expect(stored.rows[0]!.n).toBe(0);
  }, 900_000);

  it('removes the whole chain of summaries that extend one made from the file, and only those', async () => {
    const projectId = await approvedProject('Catena di riassunti');
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    await say(projectId, session.refs.sessionId!, 1, 'Ecco i miei appunti', [file('appunti.md', NOTE_TEXT)]);
    const attachment = (await attachmentsOf(projectId))[0]!;
    const account = (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [projectId])).rows[0]!.account_id;
    const summary = async (text: string, basedOn: string | null, attachments: string[]) => {
      const id = crypto.randomUUID();
      await database.pool.query(
        `INSERT INTO context_summaries (id, account_id, project_id, session_id, kind, text, first_seq, covered_seq, source_entry_ids, based_on_id, attachment_ids, created_at)
         VALUES ($1, $2, $3, NULL, 'chat', $4, 1, 1, '{}', $5, $6::uuid[], $7)`, [id, account, projectId, text, basedOn, attachments, now]);
      return id;
    };
    // One made from the file, two that extend it one after the other (they name no attachment), and an unrelated one that extends nothing.
    const root = await summary('radice', null, [attachment.attachmentId]);
    const child = await summary('figlio', root, []);
    await summary('nipote', child, []);
    const unrelated = await summary('estraneo', null, []);
    await archive(projectId, attachment.attachmentId);
    expect((await sweep()).erased).toEqual([attachment.attachmentId]);
    const left = (await database.pool.query<{ id: string }>('SELECT id FROM context_summaries WHERE project_id = $1', [projectId])).rows.map((row) => row.id);
    expect(left).toEqual([unrelated]);
  }, 600_000);

  /**
   * A project with two attachments, each sent in its own session, and one preparation that read both on demand, whose item takes a passage of each into its text
   * and cites none: the pool the roadmap opened is settled first (those preparations ran before the attachments), then the explicit one is asked for.
   */
  async function projectWithTwoReads(topic: string) {
    const projectId = await approvedProject(topic, `Leggere gli appunti A e B (${TWO_READS})`);
    // The approval's pool is scheduled in one transaction for every available target: once both targets have preparations, the whole pool is there.
    await expect.poll(async () => (await database.pool.query<{ n: number }>('SELECT count(DISTINCT target_id)::int AS n FROM exercise_preparations WHERE project_id = $1 AND unlock_ordinal IS NOT NULL', [projectId])).rows[0]!.n, { timeout: 120_000 }).toBe(2);
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.every((entry) => entry.status !== 'pending'), { timeout: 240_000 }).toBe(true);

    const first = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    await say(projectId, first.refs.sessionId!, 1, 'Ecco gli appunti A', [file('appunti-a.md', A_TEXT)]);
    const second = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'finestra' });
    await say(projectId, second.refs.sessionId!, 2, SESSION_B_TEXT, [file('appunti-b.md', B_TEXT)]);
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

  /** One two-reads project for the tests that only read it, or change only its provenance and attempts, in this order. */
  let sharedTwoReads: ReturnType<typeof projectWithTwoReads> | undefined;
  const twoReadsProject = () => (sharedTwoReads ??= projectWithTwoReads('Letture condivise'));
  const preparationExists = async (workId: string) => (await database.pool.query('SELECT 1 FROM exercise_preparations WHERE work_id = $1', [workId])).rowCount === 1;
  /** The result of reading the attachment, as the code returns it. */
  const readOf = (attachmentId: string, text: string) => ({
    name: 'read_file', args: { path: 'allegati/appunti-b.md' },
    result: { path: 'allegati/appunti-b.md', startLine: 1, endLine: 3, content: text, truncated: false, source: { sourceKind: 'attachment' as const, attachmentId, digest: 'd', derivation: 'original' as const } },
  });
  const attemptsText = async (workId: string) => JSON.stringify((await database.pool.query('SELECT raw_output FROM provider_attempts WHERE exercise_preparation_work_id = $1', [workId])).rows);
  const readIds = async (workId: string) => (await database.pool.query<{ ids: string[] | null }>("SELECT provenance->'readAttachmentIds' AS ids FROM exercise_preparations WHERE work_id = $1", [workId])).rows[0]!.ids;

  it('records the ids of what was read, and nothing of its text, and keeps them when the worker writes the provenance of the finished item', async () => {
    const { workId, a, b } = await twoReadsProject();
    const row = (await database.pool.query<{ provenance: { readAttachmentIds: string[] } }>('SELECT provenance FROM exercise_preparations WHERE work_id = $1', [workId])).rows[0]!;
    expect([...row.provenance.readAttachmentIds].sort()).toEqual([a.attachmentId, b.attachmentId].sort());
    const kept = JSON.stringify(row.provenance);
    for (const text of [A_PASSAGE, B_PASSAGE, 'Appunti A', 'Appunti B']) expect(kept).not.toContain(text);
  }, 900_000);

  it('keeps the result in the attempt and its id in the provenance together, while the attachment is active', async () => {
    const { projectId, workId, b } = await twoReadsProject();
    await database.pool.query("UPDATE exercise_preparations SET provenance = provenance - 'readAttachmentIds' WHERE work_id = $1", [workId]);
    const attempt = (await database.pool.query<{ id: string }>('SELECT id FROM provider_attempts WHERE exercise_preparation_work_id = $1 ORDER BY attempt_number LIMIT 1', [workId])).rows[0]!.id;
    const result = readOf(b.attachmentId, 'SENTINELLA-ATTIVA');
    expect(await acceptRepositoryRead(database.pool, { projectId, workId, attemptId: attempt, read: result })).toEqual(result);
    expect(await readIds(workId)).toEqual([b.attachmentId]);
    expect(await attemptsText(workId)).toContain('SENTINELLA-ATTIVA');
  }, 900_000);

  it('does not accept, record or forward the result of a read when the sweep of the attachment ran first, even if it commits while the worker waits for the lock', async () => {
    const { projectId, workId, b } = await twoReadsProject();
    await database.pool.query("UPDATE exercise_preparations SET provenance = provenance - 'readAttachmentIds' WHERE work_id = $1", [workId]);
    const attempt = (await database.pool.query<{ id: string }>('SELECT id FROM provider_attempts WHERE exercise_preparation_work_id = $1 ORDER BY attempt_number LIMIT 1', [workId])).rows[0]!.id;
    // The sweep in flight: it holds the lock of the project, has deleted the attachment and cleared the attempts of the preparation; it has not committed yet.
    const sweeping = await database.pool.connect();
    try {
      await sweeping.query('BEGIN');
      await sweeping.query('SELECT id FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
      await sweeping.query("UPDATE project_attachments SET status = 'deleted', deleted_at = now(), digest = NULL, byte_size = 0 WHERE id = $1", [b.attachmentId]);
      await sweeping.query('UPDATE provider_attempts SET raw_output = NULL, partial_text = NULL WHERE exercise_preparation_work_id = $1', [workId]);
      // The worker has just read the copy (it was still there) and now accepts the result: it waits for the lock of the project.
      const accepting = acceptRepositoryRead(database.pool, { projectId, workId, attemptId: attempt, read: readOf(b.attachmentId, 'SENTINELLA-SWEEP') });
      await expect.poll(async () => (await database.pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query = 'SELECT id FROM projects WHERE id = $1 FOR UPDATE'")).rows[0]!.n, { timeout: 60_000 }).toBeGreaterThan(0);
      await sweeping.query('COMMIT');
      const accepted = await accepting;
      expect(accepted.result).toEqual({ error: 'Fonte non più disponibile' });
    } finally {
      await sweeping.query('ROLLBACK').catch(() => undefined);
      sweeping.release();
    }
    expect(await attemptsText(workId)).not.toContain('SENTINELLA-SWEEP');
    expect(await readIds(workId)).toBeNull();
  }, 900_000);

  it('erasing the session of the second attachment still finds the preparation after the sweep of the first has cleared its attempts', async () => {
    const { projectId, workId, a, sessionB } = await projectWithTwoReads('Due letture, sweep del primo');
    await archive(projectId, a.attachmentId);
    expect((await sweep()).erased).toEqual([a.attachmentId]);
    // The sweep cleared every attempt of the preparation that read the first attachment: what proved the read of the second is no longer there.
    expect((await database.pool.query('SELECT 1 FROM provider_attempts WHERE exercise_preparation_work_id = $1 AND raw_output IS NOT NULL', [workId])).rowCount).toBe(0);
    expect(await preparationExists(workId)).toBe(true);
    await eraseTargetedObject(database.pool, { objectType: 'session', objectId: sessionB, now });
    expect(await preparationExists(workId)).toBe(false);
    expect((await client.getProject(projectId)).exercisePreparations?.some((entry) => entry.workId === workId)).toBe(false);
  }, 900_000);

  it('the sweep finds the preparation although retention already cleared the attempt that read the file, and clears the later attempts that hold a passage', async () => {
    const { projectId, workId, b } = await projectWithTwoReads('Retention prima dello sweep');
    // The second attachment was only read on demand, never offered with the context: nothing but the read tells the preparation came from it.
    const provenance = (await database.pool.query<{ provenance: { offeredPassages: { attachmentId: string }[] } }>('SELECT provenance FROM exercise_preparations WHERE work_id = $1', [workId])).rows[0]!.provenance;
    expect(provenance.offeredPassages.map((passage) => passage.attachmentId)).not.toContain(b.attachmentId);
    // The attempt that read it is past the 90 days and the others are not: retention, which the worker runs first, clears only that one.
    await database.pool.query(
      `UPDATE provider_attempts SET completed_at = $2
       WHERE exercise_preparation_work_id = $1 AND jsonb_path_exists(raw_output, '$.repositoryRead.result.** ? (@.attachmentId == $id)', jsonb_build_object('id', $3::text))`,
      [workId, new Date(now.getTime() - 100 * DAY), b.attachmentId]);
    expect((await applyTechnicalRetention(database.pool, now)).expiredAttempts).toBeGreaterThan(0);
    const later = async () => (await database.pool.query<{ raw_output: unknown }>('SELECT raw_output FROM provider_attempts WHERE exercise_preparation_work_id = $1 AND raw_output IS NOT NULL', [workId])).rows;
    expect(JSON.stringify(await later())).toContain(B_PASSAGE);
    await archive(projectId, b.attachmentId);
    expect((await sweep()).erased).toEqual([b.attachmentId]);
    expect(await later()).toEqual([]);
  }, 900_000);
});
