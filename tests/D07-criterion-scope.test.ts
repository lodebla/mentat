import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, probeDraft, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();
const submittedText = 'Le righe a sinistra restano.';
const reason = 'Non mi avete chiesto di descrivere le colonne a destra.';
const question = 'Quali righe conserva una LEFT JOIN?';
const repaired = 'Quali clienti restano dopo una LEFT JOIN con gli ordini e cosa compare nelle colonne degli ordini mancanti?';
const messages: { name: string; input: string }[] = [];
const pauseSolver = (source: 'retired' | 'history' | 'read') => ({ source, entered: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>() });
let solving: ReturnType<typeof pauseSolver> | undefined;
let revision: 'clone' | 'stale' | 'correct' = 'clone';

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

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

async function approvedProject(topic: string) {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join e subquery', expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  return id;
}

async function graded(topic: string, dontKnow = false) {
  const id = await approvedProject(topic);
  await client.choosePretest(id, { commandId: newCommandId(), choice: 'start' });
  const snapshot = await eventually(() => client.getProject(id), (s) => !!s.pretest?.currentExerciseId, 'No probe.');
  const exerciseId = snapshot.pretest!.currentExerciseId!;
  await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId,
    answer: dontKnow ? { kind: 'dont_know' } : { kind: 'answer', response: { type: 'open_short', text: submittedText } } });
  if (!dontKnow) await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  const view = await eventually(() => client.getExercise(id, exerciseId), (s) => s.phase === 'evaluated', 'Probe not graded.');
  if (view.phase !== 'evaluated') throw new Error('Expected the original verdict.');
  return { id, exerciseId, view };
}

async function replacement(id: string, itemId: string, attempt: number) {
  const result = await eventually(() => database.pool.query<{
    work_id: string; status: string; failure: string | null; final_item: { prompt: string }; provenance: { evidenceIds: string[]; private: boolean };
  }>(`SELECT work_id, status, failure, final_item, provenance FROM exercise_preparations WHERE project_id=$1 AND replaces_item_id=$2`, [id, itemId]),
  ({ rows }) => rows.length >= attempt && rows.every(({ status }) => status !== 'pending'), 'Replacement did not settle.');
  expect(result.rows).toHaveLength(attempt);
  return result.rows;
}

describe('D07: report what the question never asked for', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', async () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        let name = input.tools[0]!.function.name;
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
        const prep = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(text) as { itemId?: string; targetId?: string; level?: number; difficultyBand?: string; attachments?: { path: string }[]; draft?: object; replaces?: object } : {};
        messages.push({ name, input: text });
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        };
        else if (input.model === 'tutor' && name !== 'explain_contestation') {
          name = 'explain';
          output = { conceptId: 'joins', intent: 'Rispondere', presentation: { message: 'Ricevuto.' } };
        }
        else if (name === 'submit_exercise_draft') output = { item: prep.level === 1 ? {
          itemId: prep.itemId, knowledgeTarget: 't1', targetRevision: '1', difficultyBand: prep.difficultyBand ?? 'easy',
          level: 1, prompt: 'Una LEFT JOIN richiede corrispondenze?', type: 'true_false', memoryMeasurement: 'none',
          options: [{ id: 'a', text: 'Sì', correct: false }, { id: 'b', text: 'No', correct: true }],
          estimatedDurationSeconds: 30, version: 1, status: 'draft',
        } : { ...probeDraft(prep, 1), prompt: solving && prep.replaces ? 'Nuova prova in corso.' : question,
          ...(prep.attachments?.length && !prep.replaces ? { codeRefs: [{ path: prep.attachments[0]!.path, startLine: 1, endLine: 1 }] } : {}) } };
        else if (name === 'submit_solver_feedback') {
          const pause = solving;
          const controlled = pause && text.includes(pause.source === 'retired' ? 'Nuova prova in corso.' : 'Una LEFT JOIN richiede corrispondenze?');
          if (controlled && pause.source === 'read' && !text.includes('repositoryReads')) {
            name = 'read_file';
            output = { path: 'allegati/dati.txt' };
          } else {
            if (controlled) { pause.entered.resolve(); await pause.resume.promise; }
            const answer = controlled && pause.source === 'read' && text.includes('documento riservato') ? 'Dati riletti: documento riservato.' : 'Tutte quelle di sinistra.';
            output = { answer, assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
          }
        }
        else if (name === 'submit_verdict') output = { criteria: [{ id: 'c1', met: true, quote: submittedText }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] };
        else if (name === 'explain_contestation') output = { message: 'Il confronto riguarda la domanda, non la tua preparazione.' };
        else if (prep.replaces) output = {
          decision: 'revise', rationale: 'Precisare le colonne richieste.', unresolvedSubstantialIssue: false,
          item: { ...prep.draft, prompt: revision === 'clone' ? question : repaired },
          criterionRequests: [
            { criterionId: 'c2', quote: revision === 'correct' ? 'cosa compare nelle colonne degli ordini mancanti' : 'LEFT JOIN' },
            { criterionId: 'c1', quote: revision === 'correct' ? 'Quali clienti restano' : 'Quali righe conserva' },
          ],
        };
        else output = { decision: 'keep', rationale: 'Bozza determinabile.', unresolvedSubstantialIssue: false, item: prep.draft };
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

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    const email = 'd07@example.test';
    await client.bootstrap({ code: await createBootstrapCode(environment), email, password: 'a-long-d07-test-password', birthYear: 1990 });
    const { credentialId: endpointCredentialId } = await client.saveInstanceCredential({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` });
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    const self = (await client.listAccounts()).find((account) => account.email === email)!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server) { server.closeAllConnections(); const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  const contest = (id: string, body: object) => authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/commands/contest_evaluation`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('excludes the original once and admits only a replacement anchored to its final question', async () => {
    const { id, exerciseId, view } = await graded('Contestazione di un criterio');
    expect(view.evidence.outcome).toBe('partial');
    const itemId = view.item!.itemId;
    for (const ids of [[], ['c1'], ['absent'], ['c2', 'c1'], ['c2', 'c2']]) {
      expect((await contest(id, { commandId: newCommandId(), exerciseId, unrequestedCriterionIds: ids })).status).toBe(400);
    }
    expect(await client.getExercise(id, exerciseId)).toEqual(view);
    const before = messages.length;
    revision = 'clone';
    const command = { commandId: newCommandId(), exerciseId, unrequestedCriterionIds: ['c2'], reason };
    const [first, repeated] = await Promise.all([contest(id, command), contest(id, command)]);
    expect(first.status).toBe(200);
    expect(await repeated.json()).toEqual(await first.json());
    expect((await contest(id, { commandId: command.commandId, exerciseId, reason })).status).toBe(409);
    await client.contestEvaluation(id, { commandId: newCommandId(), exerciseId });
    const saved = await eventually(() => client.getExercise(id, exerciseId), (s) => s.phase === 'evaluated' && s.contestation?.reply?.status === 'answered', 'Missing explanation.');
    expect(saved).toMatchObject({ answer: view.answer, solution: view.solution, evidence: view.evidence, contestation: { unrequestedCriterionIds: ['c2'], reason } });
    const after = await client.getProject(id);
    expect(after.pretest?.orientations.flatMap((o) => o.supportEvidenceIds)).not.toContain(view.evidence.evidenceId);
    const [clone] = await replacement(id, itemId, 1);
    expect(clone!.status).toBe('hold');

    revision = 'stale';
    await client.retryItemReplacement(id, { commandId: newCommandId(), workId: clone!.work_id });
    const retry = (await replacement(id, itemId, 2)).find((p) => p.work_id !== clone!.work_id)!;
    expect(retry.status).toBe('hold');
    revision = 'correct';
    await client.retryItemReplacement(id, { commandId: newCommandId(), workId: retry.work_id });
    const accepted = (await replacement(id, itemId, 3)).filter((p) => p.status === 'admitted');
    expect(accepted).toMatchObject([{ final_item: { prompt: repaired }, provenance: { private: true, evidenceIds: [view.evidence.evidenceId] } }]);
    const sent = messages.slice(before);
    const attempts = sent.filter((m) => m.input.includes('"replaces"'));
    expect(attempts.map((m) => m.name)).toEqual(Array(3).fill(['submit_exercise_draft', 'submit_exercise_decision']).flat());
    for (const { input } of attempts) {
      expect(JSON.parse(input)).toMatchObject({ replaces: { unrequestedCriterionIds: ['c2'], retiredItem: { prompt: question } } });
      expect(input).not.toContain(reason);
      expect(input).not.toContain(submittedText);
    }
    const tutor = sent.filter((m) => m.name === 'explain_contestation');
    expect(tutor).toHaveLength(1);
    expect(tutor[0]!.input).toContain('"unrequestedCriterionIds":["c2"]');
    const solver = sent.filter((m) => m.name === 'submit_solver_feedback');
    expect(solver.length).toBeGreaterThanOrEqual(3);
    for (const { input } of solver) expect(input).not.toMatch(/unrequestedCriterionIds|criterionRequests|Nomina i NULL/);
    expect(await client.getExercise(id, exerciseId)).toMatchObject({ answer: view.answer, evidence: view.evidence, solution: view.solution });
  }, 120_000);

  async function projectWithSource(topic: string) {
    const id = await approvedProject(topic);
    await eventually(() => client.getProject(id), (s) => !!s.exercisePreparations?.length && s.exercisePreparations.every((p) => p.status !== 'pending'), 'Pool not ready.');
    await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1' });
    const session = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId: session.refs.sessionId!, expectedActivationVersion: 1,
      text: 'I miei appunti.', attachments: [
        { name: 'dati.txt', contentBase64: Buffer.from('Clienti documento riservato D07.').toString('base64') },
        { name: 'pubblico.txt', contentBase64: Buffer.from('Nota indipendente.').toString('base64') },
      ] });
    const uploaded = await eventually(() => client.getProject(id), (s) => s.attachments?.length === 2 && s.conversation?.status === 'idle', 'Attachment not ready.');
    return { id, attachmentId: uploaded.attachments!.find((a) => a.name === 'dati.txt')!.attachmentId };
  }

  async function gradedWithSource(topic: string) {
    const { id, attachmentId } = await projectWithSource(topic);
    await database.pool.query(`INSERT INTO exercise_item_retirements (project_id, item_id, work_id, reason, note, target_id, target_revision, level, retired_at)
      SELECT project_id, item_id, work_id, 'manual', 'test', target_id, target_revision, level, now() FROM exercise_preparations
      WHERE project_id=$1 AND status='admitted' AND target_id='t1' AND level=2 AND item_id IS NOT NULL`, [id]);
    const exerciseId = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't1' });
    const item = (await client.getExercise(id, exerciseId)).item!;
    expect(item.codeExcerpts).toMatchObject([{ source: { attachmentId } }]);
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: submittedText } } });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(id, exerciseId), (s) => s.phase === 'evaluated', 'Missing grade.');
    await eventually(() => client.getProject(id), (s) => s.exercisePreparations!.every((p) => p.status !== 'pending'), 'Background refill not ready.');
    return { id, attachmentId, item, exerciseId };
  }

  async function settled(id: string, workId: string | undefined) {
    return eventually(async () => (await client.getProject(id)).exercisePreparations?.find((p) => p.workId === workId),
      (p) => !!p && p.status !== 'pending', 'Preparation unfinished.');
  }

  it('does not send a retired prompt or report again after its attachment was archived during solving', async () => {
    const { id, attachmentId, item, exerciseId } = await gradedWithSource('Fonte ritirata durante la riparazione');
    const pause = pauseSolver('retired');
    solving = pause;
    revision = 'correct';
    let mark: number;
    try {
      await client.contestEvaluation(id, { commandId: newCommandId(), exerciseId, unrequestedCriterionIds: ['c2'] });
      await pause.entered.promise;
      expect(messages.some((m) => m.name === 'submit_exercise_draft' && m.input.includes(attachmentId) && m.input.includes('unrequestedCriterionIds'))).toBe(true);
      await client.archiveAttachment(id, { commandId: newCommandId(), attachmentId });
      mark = messages.length;
    } finally { solving = undefined; pause.resume.resolve(); }
    const [blocked] = await replacement(id, item.itemId, 1);
    expect(messages.slice(mark).some((m) => m.input.includes(attachmentId) || m.input.includes('documento riservato') || m.input.includes('unrequestedCriterionIds'))).toBe(false);
    expect(blocked!.status).toBe('failed');
    await client.retryItemReplacement(id, { commandId: newCommandId(), workId: blocked!.work_id });
    expect((await replacement(id, item.itemId, 2)).some((p) => p.status === 'admitted')).toBe(true);
    const next = messages.slice(mark).filter((m) => m.name === 'submit_exercise_decision' && m.input.includes('"replaces"'));
    expect(next).toHaveLength(1);
    expect(JSON.parse(next[0]!.input).replaces).toEqual({ reason: 'contested' });
    expect(next[0]!.input).not.toContain('documento riservato');
  }, 120_000);

  it('refuses admission when the source is archived after a valid replacement decision', async () => {
    const { id, attachmentId, item, exerciseId } = await gradedWithSource('Archivio prima di ammettere la nuova prova');
    const barrier = await database.pool.connect();
    const pause = pauseSolver('retired');
    solving = pause;
    revision = 'correct';
    try {
      await client.contestEvaluation(id, { commandId: newCommandId(), exerciseId, unrequestedCriterionIds: ['c2'] });
      await pause.entered.promise;
      // Archive holds the project lock, but cannot change the attachment until the decision is saved.
      await barrier.query('BEGIN');
      const lock = await barrier.query<{ pid: number }>('SELECT pg_backend_pid() AS pid FROM project_attachments WHERE id=$1 FOR UPDATE', [attachmentId]);
      const archive = client.archiveAttachment(id, { commandId: newCommandId(), attachmentId });
      try {
        await eventually(() => database.pool.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [lock.rows[0]!.pid]),
          (r) => !!r.rowCount, 'Archive did not reach the attachment lock.', 10_000);
        pause.resume.resolve();
        await eventually(() => database.pool.query(`SELECT work_id FROM exercise_preparations WHERE project_id=$1 AND replaces_item_id=$2
          AND status='pending' AND final_checks->>'repairVerified'='true' AND final_checks->>'valid'='true'`, [id, item.itemId]),
          (r) => r.rowCount === 1, 'No valid decision before admission.', 10_000);
      } finally {
        await barrier.query('ROLLBACK');
        await archive;
      }
    } finally {
      solving = undefined;
      pause.resume.resolve();
      barrier.release(true);
    }
    const [blocked] = await replacement(id, item.itemId, 1);
    expect(blocked).toMatchObject({ status: 'failed', failure: 'source_archived' });
  }, 120_000);

  it.each(['dati.txt', 'pubblico.txt'])('blocks only dependent history when %s is archived during solving', async (file) => {
    const { id } = await gradedWithSource(`Fonte storica, archivio di ${file}`);
    const attachmentId = (await client.getProject(id)).attachments!.find((a) => a.name === file)!.attachmentId;
    const pause = pauseSolver('history');
    solving = pause;
    const start = messages.length;
    let mark: number;
    let workId: string | undefined;
    try {
      ({ workId } = await client.prepareExercise(id, { commandId: newCommandId(), targetId: 't1', level: 1 }));
      await pause.entered.promise;
      const draft = messages.slice(start).find((m) => m.name === 'submit_exercise_draft')!;
      expect(JSON.parse(draft.input).seenExercises).toContainEqual(expect.objectContaining({ prompt: question }));
      expect(draft.input).not.toMatch(/attachmentPassages|replaces|documento riservato/);
      await client.archiveAttachment(id, { commandId: newCommandId(), attachmentId });
      mark = messages.length;
    } finally { solving = undefined; pause.resume.resolve(); }
    const last = await settled(id, workId);
    const forwarded = messages.slice(mark).some((m) => m.name === 'submit_exercise_decision' && m.input.includes(question));
    expect(forwarded).toBe(file === 'pubblico.txt');
    expect(last?.status).toBe(file === 'pubblico.txt' ? 'admitted' : 'failed');
  }, 120_000);

  it('does not reuse feedback derived from an archived read after the worker restarts', async () => {
    const { id, attachmentId } = await projectWithSource('Fonte letta prima di un arresto');
    const pause = pauseSolver('read');
    const barrier = await database.pool.connect();
    let workId: string | undefined;
    let stopped = false;
    let mark: number;
    solving = pause;
    try {
      ({ workId } = await client.prepareExercise(id, { commandId: newCommandId(), targetId: 't1', level: 1 }));
      await pause.entered.promise;
      // Stop after the result is durable but before it can be used to request the decision.
      await barrier.query('BEGIN');
      await barrier.query('SELECT work_id FROM exercise_preparations WHERE work_id=$1 FOR UPDATE', [workId]);
      pause.resume.resolve();
      await eventually(() => database.pool.query(`SELECT id FROM provider_attempts WHERE exercise_preparation_work_id=$1
        AND status='received' AND raw_output::text LIKE '%Dati riletti:%'`, [workId]), (r) => r.rowCount === 1, 'No saved feedback.', 10_000);
      await environment.killWorkers();
      stopped = true;
      await barrier.query('COMMIT');
      await client.archiveAttachment(id, { commandId: newCommandId(), attachmentId });
      mark = messages.length;
    } finally {
      solving = undefined;
      pause.resume.resolve();
      barrier.release(true);
      if (stopped) await environment.startWorker();
    }
    const last = await settled(id, workId);
    expect(messages.slice(mark).some((m) => m.input.includes('Dati riletti:'))).toBe(false);
    expect(last?.status).toBe('failed');
    const retry = await client.prepareExercise(id, { commandId: newCommandId(), targetId: 't1', level: 1 });
    expect((await settled(id, retry.workId))?.status).toBe('admitted');
  }, 150_000);

  it('never invents a criterion result for “I do not know”', async () => {
    const { id, exerciseId } = await graded('Una rinuncia', true);
    expect((await contest(id, { commandId: newCommandId(), exerciseId, unrequestedCriterionIds: ['c2'] })).status).toBe(400);
    await client.contestEvaluation(id, { commandId: newCommandId(), exerciseId });
    expect(await client.getExercise(id, exerciseId)).toMatchObject({ contestation: { reason: null } });
  }, 90_000);
});
