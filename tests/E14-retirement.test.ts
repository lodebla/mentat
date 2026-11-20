// E14 public API and database seam: permissions, history kept, one replacement per retirement, open administrations untouched,
// replacement context and privacy, retries, and the effects of a revision change.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { calculateRoadmapPatch, type RoadmapProposal } from '../packages/engine/src/index';
import { createDatabase, retireItemsForRevisionChange, type DatabaseConnection } from '../packages/db/src/index';
import type { ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();
const tutorScript: object[] = [];
let reviewerHolds = false;
/** What the generator was asked, by item id (the work id of the preparation). */
const drafts = new Map<string, { level: number; difficultyBand?: string; targetRevision: string; replaces?: { reason: string; retiredItem?: { itemId: string }; defectToAvoid?: string; newRevision?: string } }>();

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const poolItem = (itemId: string, request: { level: number; targetRevision: string; difficultyBand?: string }): object => ({
  itemId, knowledgeTarget: 't1', targetRevision: request.targetRevision, memoryMeasurement: 'none', difficultyBand: request.difficultyBand ?? 'intermediate',
  level: request.level, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
});

type Preparation = NonNullable<ProjectSnapshot['exercisePreparations']>[number];
const preparationsOf = async (id: string): Promise<Preparation[]> => (await client.getProject(id)).exercisePreparations ?? [];
const replacementsOf = (entries: Preparation[], itemId: string) => entries.filter((entry) => entry.replacesItemId === itemId);

async function settled(id: string): Promise<Preparation[]> {
  let last: Preparation[] = [];
  await expect.poll(async () => { last = await preparationsOf(id); return last.length > 0 && last.every((entry) => entry.status !== 'pending'); }, { timeout: 90_000, interval: 100 }).toBe(true);
  return last;
}

async function studying(topic: string): Promise<{ id: string; sessionId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await expect.poll(async () => (await client.getProject(id)).status, { timeout: 60_000 }).toBe('ready');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(id)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: (await client.getProject(id)).roadmap!.version });
  await settled(id);
  const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  return { id, sessionId: activation.refs.sessionId! };
}

/** The Tutor offers an exercise on t1 at this level; returns the administration (not answered). */
async function administered(id: string, sessionId: string, text: string, level: 1 | 2 = 1): Promise<{ exerciseId: string; itemId: string; targetRevision: string }> {
  tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
  const before = (await client.getProject(id)).exercises?.length ?? 0;
  await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
  await expect.poll(async () => ((await client.getProject(id)).exercises?.length ?? 0) > before, { timeout: 60_000 }).toBe(true);
  const exercise = (await client.getProject(id)).exercises!.at(-1)!;
  const row = await database.pool.query<{ item_id: string }>(`SELECT item->>'itemId' AS item_id FROM exercise_administrations WHERE id = $1`, [exercise.exerciseId]);
  return { exerciseId: exercise.exerciseId, itemId: row.rows[0]!.item_id, targetRevision: exercise.targetRevision };
}

/** Answers, waits for the evidence and for the Tutor's return turn, so the next scripted action is not consumed by it. */
async function answered(id: string, exerciseId: string): Promise<string> {
  const entries = (await client.getProject(id)).conversation?.entries.length ?? 0;
  await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o2'] } } });
  await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  await expect.poll(async () => (await client.getExercise(id, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
  const view = await client.getExercise(id, exerciseId);
  if (view.phase !== 'evaluated') throw new Error('not evaluated');
  await expect.poll(async () => { const { conversation } = await client.getProject(id); return (conversation?.entries.length ?? 0) > entries && conversation?.status === 'idle'; }, { timeout: 60_000 }).toBe(true);
  return view.evidence.evidenceId;
}

const statusOf = (promise: Promise<unknown>) => promise.then(() => 200, (error: { status?: number }) => error.status ?? 0);

describe('E14: retirement and replacement', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        let name = input.tools[0]!.function.name;
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const generated = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; level?: number; targetRevision?: string; difficultyBand?: string; replaces?: { reason: string }; draft?: { itemId: string; level: number; targetRevision: string; difficultyBand?: string } } : {};
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        };
        else if (input.model === 'tutor') {
          const next = tutorScript.shift() ?? { name: 'ask', args: { conceptId: 'joins', intent: 'Capire', presentation: { message: 'Dimmi.' }, response: { kind: 'free_text' } } };
          name = (next as { name: string }).name;
          output = (next as { args: object }).args;
        }
        else if (name === 'submit_exercise_draft') {
          drafts.set(generated.itemId!, { level: generated.level!, targetRevision: generated.targetRevision!, ...(generated.difficultyBand ? { difficultyBand: generated.difficultyBand } : {}), ...(generated.replaces ? { replaces: generated.replaces as never } : {}) });
          output = { item: poolItem(generated.itemId!, { level: generated.level!, targetRevision: generated.targetRevision!, ...(generated.difficultyBand ? { difficultyBand: generated.difficultyBand } : {}) }) };
        }
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else if (reviewerHolds) output = { decision: 'hold', rationale: 'Ambiguo.', unresolvedSubstantialIssue: true, item: generated.draft };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: generated.draft };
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e14-api@example.test', password: 'a-long-e14-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    const self = (await client.listAccounts()).find((account) => account.email === 'e14-api@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('needs the tester view and an item of the project, keeps history and evidences, shows the effects and queues one replacement even for concurrent commands', async () => {
    const { id, sessionId } = await studying('Ritiro API');
    const other = await studying('Altro progetto');
    const seen = await administered(id, sessionId, 'Mettimi alla prova');
    const evidenceId = await answered(id, seen.exerciseId);
    const pool = await settled(id);
    const spare = pool.find((entry) => entry.status === 'admitted' && entry.level === 1 && entry.itemId !== seen.itemId)!;
    // Shape a spare pool item as a private one of another band: the replacement must keep both.
    await database.pool.query(`UPDATE exercise_preparations SET final_item = jsonb_set(final_item, '{difficultyBand}', '"hard"'), provenance = '{"version":1,"private":true,"privateReasons":["attachments"]}'::jsonb WHERE work_id = $1`, [spare.workId]);

    // Permissions: the tester view must be on; the item must belong to the project.
    await client.setTesterView({ active: false });
    expect(await statusOf(client.retireExerciseItem(id, { commandId: newCommandId(), itemId: seen.itemId, note: 'Distrattore ambiguo' }))).toBe(403);
    await client.setTesterView({ active: true });
    expect(await statusOf(client.retireExerciseItem(other.id, { commandId: newCommandId(), itemId: seen.itemId, note: 'Altro progetto' }))).toBe(404);
    expect(await statusOf(client.retireExerciseItem(id, { commandId: newCommandId(), itemId: 'inesistente', note: 'Non esiste' }))).toBe(404);
    expect(await statusOf(client.retireExerciseItem(id, { commandId: newCommandId(), itemId: seen.itemId, note: '   ' }))).toBe(400);
    expect(replacementsOf(await preparationsOf(id), seen.itemId)).toHaveLength(0);

    // Two different commands retire the same item at once: one wins, the other conflicts, one replacement is queued.
    const results = await Promise.all([
      statusOf(client.retireExerciseItem(id, { commandId: newCommandId(), itemId: seen.itemId, note: 'Distrattore ambiguo' })),
      statusOf(client.retireExerciseItem(id, { commandId: newCommandId(), itemId: seen.itemId, note: 'Distrattore ambiguo, da me' })),
    ]);
    expect(results.sort()).toEqual([200, 409]);
    expect(await statusOf(client.retireExerciseItem(id, { commandId: newCommandId(), itemId: seen.itemId, note: 'Ancora' }))).toBe(409);
    await client.retireExerciseItem(id, { commandId: newCommandId(), itemId: spare.itemId!, note: 'Secondo item' });

    const after = await settled(id);
    const replacement = replacementsOf(after, seen.itemId);
    expect(replacement).toHaveLength(1);
    expect(replacement[0]).toMatchObject({ status: 'admitted', level: 1, targetId: 't1', targetRevision: '1' });
    expect(replacement[0]!.itemId).not.toBe(seen.itemId);
    // The effects are in the public snapshot: the reason, the tester's note, and the evidence of the item, still there.
    expect(after.find((entry) => entry.workId === after.find((candidate) => candidate.itemId === seen.itemId)!.workId)!.retirement).toMatchObject({ reason: 'manual', newRevision: null, evidenceIds: [evidenceId] });
    expect(after.find((entry) => entry.itemId === seen.itemId)!.retirement!.note).toMatch(/^Distrattore ambiguo/);
    const stored = await database.pool.query<{ evidences: string; active: string }>(`SELECT count(*) AS evidences, count(*) FILTER (WHERE id = $2) AS active FROM exercise_evidences WHERE project_id = $1`, [id, evidenceId]);
    expect(stored.rows[0]).toEqual({ evidences: '1', active: '1' });
    expect(await client.getExercise(id, seen.exerciseId)).toMatchObject({ phase: 'evaluated', evidence: { evidenceId } });
    // The generator was told which item to replace and the tester's note as the defect to avoid.
    expect(drafts.get(replacement[0]!.itemId!)?.replaces).toMatchObject({ reason: 'manual', retiredItem: { itemId: seen.itemId } });
    expect(drafts.get(replacement[0]!.itemId!)?.replaces?.defectToAvoid).toMatch(/^Distrattore ambiguo/);

    // Level, band and privacy are those of the retired item.
    const spareReplacement = replacementsOf(after, spare.itemId!)[0]!;
    expect(spareReplacement).toMatchObject({ status: 'admitted', level: 1 });
    const kept = await database.pool.query<{ band: string; provenance: { private: boolean; privateReasons: string[]; replacesItemId: string } }>(`SELECT final_item->>'difficultyBand' AS band, provenance FROM exercise_preparations WHERE work_id = $1`, [spareReplacement.workId]);
    expect(kept.rows[0]!.band).toBe('hard');
    expect(kept.rows[0]!.provenance).toMatchObject({ private: true, privateReasons: ['attachments'], replacesItemId: spare.itemId });

    // A retired item never comes back, and a new exercise is never the retired one.
    const next = await administered(id, sessionId, 'Un’altra prova');
    expect([seen.itemId, spare.itemId]).not.toContain(next.itemId);
    const events = await database.pool.query<{ event_type: string }>(`SELECT event_type FROM project_events WHERE project_id = $1 AND event_type = 'exercise_item_retired'`, [id]);
    expect(events.rowCount).toBe(2);
  }, 400_000);

  it('leaves an open administration on its original item and lets it produce its evidence', async () => {
    const { id, sessionId } = await studying('Somministrazione aperta');
    const open = await administered(id, sessionId, 'Mettimi alla prova');
    await settled(id);
    await client.retireExerciseItem(id, { commandId: newCommandId(), itemId: open.itemId, note: 'Ritirato mentre è aperto' });
    expect(await client.getExercise(id, open.exerciseId)).toMatchObject({ phase: 'awaiting_answer', targetRevision: '1' });
    const evidenceId = await answered(id, open.exerciseId);
    expect(await client.getExercise(id, open.exerciseId)).toMatchObject({ phase: 'evaluated', evidence: { evidenceId } });
    expect((await preparationsOf(id)).find((entry) => entry.itemId === open.itemId)!.retirement).toMatchObject({ reason: 'manual', evidenceIds: [evidenceId] });
  }, 300_000);

  it('retries a failed replacement once, as a separate tracked work, and never an admitted or unknown one', async () => {
    const { id, sessionId } = await studying('Riprova');
    const seen = await administered(id, sessionId, 'Mettimi alla prova');
    await settled(id);
    reviewerHolds = true;
    await client.retireExerciseItem(id, { commandId: newCommandId(), itemId: seen.itemId, note: 'Errore nel testo' });
    const failed = (await (async () => { let list: Preparation[] = []; await expect.poll(async () => { list = replacementsOf(await preparationsOf(id), seen.itemId); return list.some((entry) => entry.status === 'hold'); }, { timeout: 60_000 }).toBe(true); return list; })())[0]!;
    // The reason of the failure is shown with the failed replacement.
    expect(failed.failure).toBe('Ambiguo.');
    expect(await statusOf(client.retryItemReplacement(id, { commandId: newCommandId(), workId: crypto.randomUUID() }))).toBe(404);

    reviewerHolds = false;
    await client.setTesterView({ active: false });
    expect(await statusOf(client.retryItemReplacement(id, { commandId: newCommandId(), workId: failed.workId }))).toBe(403);
    await client.setTesterView({ active: true });
    await client.retryItemReplacement(id, { commandId: newCommandId(), workId: failed.workId });
    expect(await statusOf(client.retryItemReplacement(id, { commandId: newCommandId(), workId: failed.workId }))).toBe(409);
    await expect.poll(async () => replacementsOf(await preparationsOf(id), seen.itemId).some((entry) => entry.status === 'admitted'), { timeout: 60_000 }).toBe(true);
    const all = replacementsOf(await preparationsOf(id), seen.itemId);
    expect(all).toHaveLength(2);
    const retried = all.find((entry) => entry.status === 'admitted')!;
    expect(retried).toMatchObject({ retryOfWorkId: failed.workId, level: 1 });
    expect(await statusOf(client.retryItemReplacement(id, { commandId: newCommandId(), workId: retried.workId }))).toBe(409);
  }, 300_000);

  it('a revision change retires the pool items of the changed target with one replacement each for the new revision, without touching open administrations or evidences', async () => {
    const { id, sessionId } = await studying('Cambio di revisione');
    const answeredBefore = await administered(id, sessionId, 'Prima prova');
    const evidenceId = await answered(id, answeredBefore.exerciseId);
    const open = await administered(id, sessionId, 'Seconda prova');
    const before = await settled(id);
    const admittedBefore = before.filter((entry) => entry.status === 'admitted' && entry.targetRevision === '1');
    expect(admittedBefore.length).toBeGreaterThanOrEqual(3);

    // Roadmap's own pure effects for a new revision of t1, then the confirmed state the patch commit leaves behind.
    const roadmapRow = await database.pool.query<{ proposal: RoadmapProposal; version: number }>('SELECT proposal, version FROM project_roadmaps WHERE project_id = $1', [id]);
    const patch = calculateRoadmapPatch({ roadmap: roadmapRow.rows[0]!.proposal, now: new Date(), operations: [{ type: 'update_target', targetId: 't1', change: { kind: 'same_objective', statement: 'Spiegare una join con parole nuove', requiredLevel: 2 } }] });
    expect(patch.committable).toBe(true);
    const revisionEffect = patch.effects.find((effect) => effect.type === 'target_revision_created')!;
    if (revisionEffect.type !== 'target_revision_created') throw new Error('no revision effect');
    // The approved roadmap keeps the proposal fields only: the superseded-revision history belongs to the patch preview.
    const approved: RoadmapProposal = { version: patch.proposal!.version, concepts: patch.proposal!.concepts, targets: patch.proposal!.targets, performances: patch.proposal!.performances };
    const queued = await (async () => {
      const connection = await database.pool.connect();
      try {
        await connection.query('BEGIN');
        await connection.query('SELECT id FROM projects WHERE id = $1 FOR UPDATE', [id]);
        await connection.query('UPDATE project_roadmaps SET proposal = $2::jsonb, version = version + 1 WHERE project_id = $1', [id, JSON.stringify(approved)]);
        const accountId = (await connection.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [id])).rows[0]!.account_id;
        const work = await retireItemsForRevisionChange(connection, { accountId, projectId: id, effects: patch.effects, now: new Date(), causedBy: newCommandId() });
        // Delivered twice (a redelivery): nothing more is queued.
        expect(await retireItemsForRevisionChange(connection, { accountId, projectId: id, effects: patch.effects, now: new Date(), causedBy: newCommandId() })).toEqual([]);
        await connection.query('COMMIT');
        return work;
      } catch (error) { await connection.query('ROLLBACK'); throw error; } finally { connection.release(); }
    })();
    expect(queued).toHaveLength(admittedBefore.length);

    // The open administration stays on revision 1, the evidence stays, and the retired items carry the reason and the new revision.
    expect(await client.getExercise(id, open.exerciseId)).toMatchObject({ phase: 'awaiting_answer', targetRevision: '1' });
    const retired = (await preparationsOf(id)).filter((entry) => entry.retirement);
    expect(retired).toHaveLength(admittedBefore.length);
    expect(retired.every((entry) => entry.retirement!.reason === 'revision_changed' && entry.retirement!.newRevision === revisionEffect.currentRevision && entry.retirement!.note === null)).toBe(true);
    expect(retired.find((entry) => entry.itemId === answeredBefore.itemId)!.retirement!.evidenceIds).toEqual([evidenceId]);

    // Each replacement is for the new revision, keeps level and band, and the pool is not refilled a second time.
    const after = await settled(id);
    const replacements = after.filter((entry) => entry.replacesItemId);
    expect(replacements).toHaveLength(admittedBefore.length);
    expect(replacements.every((entry) => entry.status === 'admitted' && entry.targetRevision === revisionEffect.currentRevision)).toBe(true);
    expect(replacements.map((entry) => [entry.level, drafts.get(entry.itemId!)!.difficultyBand].join('/')).sort()).toEqual(admittedBefore.map((entry) => [entry.level, 'intermediate'].join('/')).sort());
    expect(drafts.get(replacements[0]!.itemId!)?.replaces).toMatchObject({ reason: 'revision_changed', newRevision: revisionEffect.currentRevision });
    // The replacements took the slots of the retired items: the pool scheduler did not fill them a second time
    // (it may still unlock further levels of the new revision, which is ordinary availability and not part of this check).
    for (const level of new Set(admittedBefore.map((entry) => entry.level))) {
      expect(after.filter((entry) => entry.targetRevision === revisionEffect.currentRevision && entry.level === level)).toHaveLength(admittedBefore.filter((entry) => entry.level === level).length);
    }

    // The open administration is still answerable and its evidence is for the revision it was shown on.
    const openEvidence = await answered(id, open.exerciseId);
    const evidences = await database.pool.query<{ id: string; target_revision: string }>('SELECT id, target_revision FROM exercise_evidences WHERE project_id = $1 ORDER BY created_at', [id]);
    expect(evidences.rows).toEqual([{ id: evidenceId, target_revision: '1' }, { id: openEvidence, target_revision: '1' }]);
    // New choices use the replacements of the new revision.
    const next = await administered(id, sessionId, 'Terza prova');
    expect(next.targetRevision).toBe(revisionEffect.currentRevision);
    expect(replacements.map((entry) => entry.itemId)).toContain(next.itemId);
  }, 400_000);
});
