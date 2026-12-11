// G17: «Aggiorna» through the public API, with Postgres, web, worker, a local Git origin and a controlled provider. The update is an
// explicit command of the learner; the new copy enters the project's serialized order together with the new revisions of the targets
// linked to the code, while learned targets, granted access, evidence and memory keep their history.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import type { AcceptedReceipt, ProjectEvent, ProjectSnapshot } from '../packages/contract/src/index';
import type { ProgressReading } from '../packages/engine/src/progress-reading';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
let root = '';
let source = '';
let now = new Date('2026-01-02T03:04:05.000Z');
const performanceId = crypto.randomUUID();
const previousRoot = process.env.MENTAT_REPOSITORY_ROOT;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const code = (factor: number): string => `export function applyLag(ms: number) {\n  return ms * ${factor};\n}\n`;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: source, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
}

function commitFile(content: string, message: string, amend = false): string {
  writeFileSync(join(source, 'src', 'replica.ts'), content);
  git('add', '-f', '.');
  git('commit', '-q', ...(amend ? ['--amend'] : []), '-m', message);
  return git('rev-parse', 'HEAD');
}

// `replica` cites the code and opens `uso`; `uso` and `base` are general concepts.
const roadmap = () => ({
  version: '1',
  concepts: [
    { id: 'replica', title: 'Applicare il ritardo della replica', estimatedMinutes: 30, prerequisiteIds: [], codeRefs: [{ path: 'src/replica.ts', startLine: 1, endLine: 3 }] },
    { id: 'uso', title: 'Usare la replica in un servizio', estimatedMinutes: 25, prerequisiteIds: ['replica'] },
    { id: 'base', title: 'Latenza e tempo', estimatedMinutes: 25, prerequisiteIds: [] },
  ],
  targets: [
    { id: 'replica-1', conceptId: 'replica', revision: '1', statement: 'Spiegare applyLag', requiredLevel: 2 },
    { id: 'replica-2', conceptId: 'replica', revision: '1', statement: 'Modificare applyLag', requiredLevel: 2 },
    { id: 'uso-1', conceptId: 'uso', revision: '1', statement: 'Usare applyLag in un servizio', requiredLevel: 2 },
    { id: 'base-1', conceptId: 'base', revision: '1', statement: 'Definire la latenza', requiredLevel: 2 },
  ],
  performances: [{ id: performanceId, description: 'Modificare applyLag nel repository Replica', conceptIds: ['replica', 'uso', 'base'] }],
});

/** Closed items by level (multiple choice at 1, completion at 2) and an open one at 3: `applyLag` is the right answer. */
// The controlled exercise model cites the repository for code targets, so measured attempts carry their copy ID.
const poolItem = (request: { itemId: string; knowledgeTarget: string; level: number; targetRevision: string; difficultyBand?: string }): object => ({
  itemId: request.itemId, knowledgeTarget: request.knowledgeTarget, targetRevision: request.targetRevision, memoryMeasurement: 'none',
  difficultyBand: request.difficultyBand ?? 'intermediate', level: request.level, estimatedDurationSeconds: 45, version: 1, status: 'draft',
  ...(request.knowledgeTarget.startsWith('replica') ? { codeRefs: [{ path: 'src/replica.ts', startLine: 1, endLine: 3 }] } : {}),
  ...(request.level === 1 ? {
    type: 'multiple_choice', prompt: `Domanda ${request.itemId}: quale funzione applica il ritardo della replica?`,
    options: [{ id: 'o1', text: 'applyLag', correct: true }, { id: 'o2', text: 'applyLead', correct: false }],
  } : request.level === 2 ? {
    type: 'completion', prompt: `Completa ${request.itemId}: la funzione che applica il ritardo della replica è …`, ordered: true,
    spaces: [{ id: 's1', acceptedAnswers: ['applyLag'] }],
  } : {
    type: 'open_short', prompt: `Scenario ${request.itemId}: spiega che cosa restituisce applyLag.`, referenceAnswer: 'Il ritardo moltiplicato.',
    evaluation: { criteria: [{ id: 'c1', text: 'Parla del ritardo moltiplicato' }] },
  }),
});

type Preparation = NonNullable<ProjectSnapshot['exercisePreparations']>[number];

async function settled(id: string): Promise<Preparation[]> {
  let last: Preparation[] = [];
  await expect.poll(async () => { last = (await client.getProject(id)).exercisePreparations ?? []; return last.length > 0 && last.every((entry) => entry.status !== 'pending'); }, { timeout: 90_000, interval: 100 }).toBe(true);
  return last;
}

/** A first import of `local:repo` on `reference` (or on the folder's current branch). */
async function imported(topic: string, reference?: string): Promise<string> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Capire la latenza della replica', expectedCapabilities: 'Modificare applyLag nel repository Replica' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 60_000 }).toBe('ready');
  await client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:repo', ...(reference === undefined ? {} : { reference }) });
  await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
  return project.projectId;
}

/** The outcome of the update accepted with `receipt`, once the worker has recorded it. */
async function outcome(projectId: string, receipt: AcceptedReceipt): Promise<ProjectSnapshot> {
  let snapshot: ProjectSnapshot | undefined;
  await expect.poll(async () => {
    snapshot = await client.getProject(projectId);
    const update = snapshot.repositoryUpdate;
    return !!update && update.updateId === receipt.refs.repositoryImportId && update.status !== 'updating';
  }, { timeout: 60_000, interval: 100 }).toBe(true);
  return snapshot!;
}

/** A real pass on the target at its required level, reached as a learner does: a right answer at level 1, then one at level 2, each evaluated. */
async function passed(id: string, targetId: string): Promise<void> {
  for (const type of ['multiple_choice', 'completion']) {
    const exerciseId = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId });
    expect((await client.getExercise(id, exerciseId)).item?.type).toBe(type);
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: type === 'multiple_choice'
      ? { type: 'multiple_choice', selectedOptionIds: ['o1'] } : { type: 'completion', answers: [{ spaceId: 's1', value: 'applyLag' }] } } });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(id, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
  }
}

const revisionsOf = (snapshot: ProjectSnapshot): Record<string, string> =>
  Object.fromEntries((snapshot.roadmap?.proposal?.targets ?? []).map((target) => [target.id, target.revision]));
const nodeOf = (snapshot: ProjectSnapshot, conceptId: string) => snapshot.focus.availability.find((entry) => entry.conceptId === conceptId)!;

describe('G17: «Aggiorna» moves the project to the current commit of its reference and asks to reconfirm the code-linked targets', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-g17-update-'));
    source = join(root, 'learner', 'repo');
    mkdirSync(join(source, 'src'), { recursive: true });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'fixture@example.test');
    git('config', 'user.name', 'Fixture');
    commitFile(code(2), 'first');
    process.env.MENTAT_REPOSITORY_ROOT = root;

    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools?: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        const names = (input.tools ?? []).map((tool) => tool.function.name);
        let name = ['propose_roadmap', 'submit_exercise_draft', 'submit_solver_feedback', 'submit_exercise_decision'].find((candidate) => names.includes(candidate)) ?? names[0] ?? 'ask';
        const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
        const generated = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; targetId?: string; level?: number; targetRevision?: string; difficultyBand?: string; draft?: object } : {};
        let output: unknown;
        if (name === 'propose_roadmap') output = roadmap();
        else if (input.model === 'tutor') {
          name = 'ask';
          output = { conceptId: 'replica', intent: 'Capire', presentation: { message: 'Dimmi.' }, response: { kind: 'free_text' } };
        }
        else if (name === 'submit_exercise_draft') output = { item: poolItem({ itemId: generated.itemId!, knowledgeTarget: generated.targetId ?? 'replica-1', level: generated.level!, targetRevision: generated.targetRevision!, ...(generated.difficultyBand ? { difficultyBand: generated.difficultyBand } : {}) }) };
        else if (name === 'submit_solver_feedback') output = { answer: 'applyLag', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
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

    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true, clock: { now: () => now } });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g17-update@example.test', username: 'learner', password: 'a-long-g17-update-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server?.listening) { const closed = once(server, 'close'); server.close(); await closed; }
    if (previousRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT;
    else process.env.MENTAT_REPOSITORY_ROOT = previousRoot;
    if (root) rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it('follows a branch rewritten by a force push and a moved tag to their current content, naming the reference and both commits', async () => {
    git('checkout', '-q', 'main');
    const before = commitFile(code(5), 'before the rewrite');
    const projectId = await imported('Branch riscritto');
    const original = (await client.getProject(projectId)).repositorySource!;
    expect(original.snapshot.commit).toBe(before);

    // A force push: `main` now points to a commit that does not contain the imported one.
    const rewritten = commitFile(code(6), 'rewritten', true);
    expect(git('merge-base', 'main', before)).not.toBe(before);
    const updated = await outcome(projectId, await client.updateRepository(projectId, { commandId: newCommandId() }));
    expect(updated.repositoryUpdate).toMatchObject({ status: 'updated', reference: 'refs/heads/main', previousCommit: before, newCommit: rewritten });
    expect(updated.repositoryUpdate!.message).toBe(`\`main\`: da \`${before.slice(0, 7)}\` a \`${rewritten.slice(0, 7)}\``);
    expect(updated.repositorySource).toMatchObject({ sourceId: original.sourceId, ref: 'refs/heads/main', snapshot: { commit: rewritten, ref: 'refs/heads/main' } });
    expect(updated.repositorySource!.snapshot.snapshotId).not.toBe(original.snapshot.snapshotId);
    // The first import stays what it was: the update has its own view.
    expect(updated.repositoryImport?.status).toBe('completed');

    // A moved tag imports its current content too.
    git('tag', '-f', 'v1', rewritten);
    const tagged = await imported('Tag spostato', 'v1');
    expect((await client.getProject(tagged)).repositorySource!.ref).toBe('refs/tags/v1');
    const moved = commitFile(code(7), 'after the tag');
    git('tag', '-f', 'v1', moved);
    const retagged = await outcome(tagged, await client.updateRepository(tagged, { commandId: newCommandId() }));
    expect(retagged.repositoryUpdate).toMatchObject({ status: 'updated', reference: 'refs/tags/v1', previousCommit: rewritten, newCommit: moved });
    expect(retagged.repositoryUpdate!.message).toBe(`\`v1\`: da \`${rewritten.slice(0, 7)}\` a \`${moved.slice(0, 7)}\``);
    expect(retagged.repositorySource!.snapshot.commit).toBe(moved);
  }, 300_000);

  it('keeps the current copy when the branch disappeared and then follows the reference the learner chooses', async () => {
    git('checkout', '-q', '-b', 'topic');
    const topicCommit = commitFile(code(8), 'topic');
    git('checkout', '-q', 'main');
    const projectId = await imported('Branch sparito', 'topic');
    const before = await client.getProject(projectId);
    git('branch', '-q', '-D', 'topic');

    const missing = await outcome(projectId, await client.updateRepository(projectId, { commandId: newCommandId() }));
    expect(missing.repositoryUpdate).toMatchObject({ status: 'reference_missing', reference: 'refs/heads/topic', previousCommit: topicCommit, newCommit: null, errorCode: 'reference_missing' });
    expect(missing.repositoryUpdate!.message).toBe('Il branch `topic` non esiste più su `local:repo`.');
    expect(missing.repositoryUpdate!.availableReferences.map(({ name }) => name)).toContain('refs/heads/main');
    expect(missing.repositorySource).toEqual(before.repositorySource);
    expect(missing.repositoryImport).toEqual(before.repositoryImport);

    // Choosing another reference is an update towards that reference's commit.
    const mainCommit = git('rev-parse', 'main');
    const chosen = await outcome(projectId, await client.updateRepository(projectId, { commandId: newCommandId(), reference: 'refs/heads/main' }));
    expect(chosen.repositoryUpdate).toMatchObject({ status: 'updated', reference: 'refs/heads/main', previousCommit: topicCommit, newCommit: mainCommit });
    expect(chosen.repositorySource).toMatchObject({ ref: 'refs/heads/main', snapshot: { commit: mainCommit } });
  }, 300_000);

  it('answers «Già aggiornato» on a fixed commit, without a new copy, until the learner chooses another reference', async () => {
    git('checkout', '-q', 'main');
    const fixed = git('rev-parse', 'HEAD');
    const projectId = await imported('Commit fisso', fixed);
    const before = await client.getProject(projectId);
    expect(before.repositorySource!.ref).toBe(fixed);
    const later = commitFile(code(9), 'later');

    const same = await outcome(projectId, await client.updateRepository(projectId, { commandId: newCommandId() }));
    expect(same.repositoryUpdate).toMatchObject({ status: 'up_to_date', reference: fixed, previousCommit: fixed, newCommit: fixed, message: 'Già aggiornato.' });
    expect(same.repositorySource).toEqual(before.repositorySource);

    const chosen = await outcome(projectId, await client.updateRepository(projectId, { commandId: newCommandId(), reference: 'main' }));
    expect(chosen.repositoryUpdate).toMatchObject({ status: 'updated', reference: 'refs/heads/main', previousCommit: fixed, newCommit: later });
    expect(chosen.repositorySource).toMatchObject({ ref: 'refs/heads/main', snapshot: { commit: later } });
  }, 300_000);

  it('FIXG17 #1: keeps snapshots and history readable for long Git branch names on both terminal outcomes', async () => {
    git('checkout', '-q', 'main');
    const name = ['long', ...Array.from({ length: 6 }, (_, index) => `branch-${index}-${'q'.repeat(85)}`)].join('/');
    const reference = `refs/heads/${name}`;
    git('branch', name);
    const id = await imported('Branch dal nome lungo', name);
    const newer = commitFile(code(12), 'new commit on the long branch');
    git('branch', '-f', name, newer);
    const updated = await outcome(id, await client.updateRepository(id, { commandId: newCommandId() }));
    expect(updated.repositoryUpdate).toMatchObject({ status: 'updated', reference, newCommit: newer });
    expect(updated.repositoryUpdate!.message!.length).toBeLessThanOrEqual(500);
    git('branch', '-D', name);
    const missing = await outcome(id, await client.updateRepository(id, { commandId: newCommandId() }));
    expect(missing.repositoryUpdate).toMatchObject({ status: 'reference_missing', reference });
    expect(missing.repositorySource).toEqual(updated.repositorySource);
    const { events } = await client.getProjectEventHistory(id);
    expect(events.map(({ type }) => type)).toEqual(expect.arrayContaining(['repository_update_completed', 'repository_update_failed']));
  });

  it('FIXG17 #2: changes the tracked ref at the same SHA, keeping the entire immutable snapshot', async () => {
    git('checkout', '-q', 'main');
    const id = await imported('Cambio riferimento sullo stesso SHA', git('rev-parse', 'HEAD'));
    const before = (await client.getProject(id)).repositorySource!;
    const tracked = await outcome(id, await client.updateRepository(id, { commandId: newCommandId(), reference: 'main' }));
    expect(tracked.repositoryUpdate).toMatchObject({ status: 'up_to_date', reference: 'refs/heads/main' });
    expect(tracked.repositorySource).toEqual({ ...before, ref: 'refs/heads/main' });
    const newer = commitFile(code(13), 'advance main');
    const updated = await outcome(id, await client.updateRepository(id, { commandId: newCommandId() }));
    expect(updated.repositorySource?.snapshot.commit).toBe(newer);
  });

  it('FIXG17 #4: remembers the missing reference even when the origin publishes no branch or tag', async () => {
    const id = await imported('Origine senza riferimenti', 'main');
    const before = (await client.getProject(id)).repositorySource!;
    const refs = git('for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/tags').split('\n');
    git('checkout', '-q', '--detach');
    try {
      for (const ref of refs) git('update-ref', '-d', ref.split(' ')[1]!);
      const missing = await outcome(id, await client.updateRepository(id, { commandId: newCommandId() }));
      expect(missing.repositoryUpdate).toMatchObject({ status: 'reference_missing', reference: 'refs/heads/main', availableReferences: [] });
      expect(missing.repositorySource).toEqual(before);
    } finally {
      for (const ref of refs) {
        const [commit, name] = ref.split(' ');
        git('update-ref', name!, commit!);
      }
      git('checkout', '-q', 'main');
    }
  });

  it('FIXG17 #10: starts a manual update using a reserved slot when general slots are occupied', async () => {
    const id = await imported('Aggiornamento interattivo');
    const before = (await client.getProject(id)).repositorySource!;
    const slots = await database.pool.connect();
    try {
      await slots.query('SELECT pg_advisory_lock(1296389185, slot) FROM generate_series(1, 3) AS slot');
      const receipt = await client.updateRepository(id, { commandId: newCommandId() });
      await expect.poll(async () => {
        const result = await database.pool.query<{ slot: number; priority: number }>(
          `SELECT slot, priority FROM worker_executions WHERE work_id=$1`, [receipt.workId]);
        return result.rows[0];
      }, { timeout: 60_000 }).toEqual({ slot: 4, priority: 1 });
      expect((await outcome(id, receipt)).repositorySource).toEqual(before);
    } finally {
      await slots.query('SELECT pg_advisory_unlock_all()');
      slots.release();
    }
  });

  it('FIX2G17: processes an accepted update already queued by the previous worker version', async () => {
    const id = await imported('Aggiornamento già accodato');
    const before = (await client.getProject(id)).repositorySource!;
    await environment.stopWorkersGracefully();
    let receipt: AcceptedReceipt;
    try {
      receipt = await client.updateRepository(id, { commandId: newCommandId() });
      // A pre-upgrade producer persisted this exact payload and queue claim on repository.import.
      const job = await database.pool.query(
        `UPDATE pgboss.job SET name='repository.import', priority=-1
         WHERE name='repository.import-interactive' AND state='created' AND data->>'workId'=$1`, [receipt.workId]);
      expect(job.rowCount).toBe(1);
    } finally {
      await environment.startWorker();
    }
    await expect.poll(async () => (await database.pool.query<{ slot: number | null; priority: number }>(
      'SELECT slot, priority FROM worker_executions WHERE work_id=$1', [receipt.workId])).rows[0],
    { timeout: 60_000 }).toMatchObject({ slot: expect.any(Number), priority: 1 });
    const finished = await outcome(id, receipt);
    expect(finished.repositoryUpdate?.status).toBe('up_to_date');
    expect(finished.repositorySource).toEqual(before);
  });

  it('renews the code-linked targets in the same fact as the new copy, keeping learned targets, access, evidence and memory history; superseded items are retired and regenerated', async () => {
    git('checkout', '-q', 'main');
    const oldCommit = git('rev-parse', 'HEAD');
    const project = await client.createProject({ commandId: newCommandId(), topic: 'Riconferma del codice', goal: { expectedKnowledge: 'Capire la latenza della replica', expectedCapabilities: 'Modificare applyLag nel repository Replica' } });
    const id = project.projectId;
    await expect.poll(async () => (await client.getProject(id)).status, { timeout: 60_000 }).toBe('ready');
    await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Modificare applyLag nel repository Replica' }] });
    await client.importRepository(id, { commandId: newCommandId(), url: 'local:repo' });
    await expect.poll(async () => (await client.getProject(id)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
    await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(id)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: (await client.getProject(id)).roadmap!.version });
    await settled(id);
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    await passed(id, 'replica-1');
    await passed(id, 'replica-2');
    const original = (await settled(id)).filter((entry) => entry.status === 'admitted' && entry.targetId.startsWith('replica') && entry.targetRevision === '1');
    expect(original.length).toBeGreaterThan(0);
    const general = (await settled(id)).filter((entry) => entry.status === 'admitted' && !entry.targetId.startsWith('replica'));
    // Same commit: «Già aggiornato», no new copy and no new revision of any target (from the former G17 acceptance test).
    const sameCommit = await outcome(id, await client.updateRepository(id, { commandId: newCommandId() }));
    expect(sameCommit.repositoryUpdate).toMatchObject({ status: 'up_to_date', reference: 'refs/heads/main', previousCommit: oldCommit, newCommit: oldCommit, message: 'Già aggiornato.' });
    expect(revisionsOf(sameCommit)).toEqual({ 'replica-1': '1', 'replica-2': '1', 'uso-1': '1', 'base-1': '1' });
    expect(sameCommit.roadmap!.proposal!.targetRevisionHistory ?? []).toEqual([]);
    const before = await client.getProject(id);
    const progress = async () => {
      const result = await authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/progress-reading`);
      expect(result.status).toBe(200);
      return result.json() as Promise<ProgressReading>;
    };
    const firstMilestones = (await progress()).history;
    expect(firstMilestones.targets.map(({ targetId, revision }) => [targetId, revision])).toEqual([['replica-1', '1'], ['replica-2', '1']]);
    expect(nodeOf(before, 'replica')).toMatchObject({ progress: 'learned', learnedTargetCount: 2, reconfirmTargetIds: [] });
    expect(nodeOf(before, 'uso').availability).not.toBe('locked');

    // The old version must be in force for a nonzero interval before the update.
    now = new Date(now.getTime() + 60_000);
    await environment.restart();
    cookie = '';
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.login({ identifier: 'g17-update@example.test', password: 'a-long-g17-update-password' });

    const newCommit = commitFile(code(10), 'new code');
    // A new commit on the followed branch is not picked up without an explicit command. Nothing schedules updates of a learner's
    // repository; as the signal that the worker had its chance, a later job of the same queues (an import, then an update of another
    // project) completes, and only then the absence of any update of this project is checked.
    const control = await imported('Controllo della coda');
    await outcome(control, await client.updateRepository(control, { commandId: newCommandId() }));
    const stillOld = await client.getProject(id);
    expect(stillOld.repositorySource!.snapshot.commit).toBe(oldCommit);
    expect(stillOld.repositoryUpdate?.updateId).toBe(sameCommit.repositoryUpdate!.updateId);
    expect(revisionsOf(stillOld)).toEqual(revisionsOf(sameCommit));
    expect((await database.pool.query("SELECT 1 FROM repository_imports WHERE project_id=$1 AND purpose='update'", [id])).rowCount).toBe(1);
    // Two concurrent updates: one is accepted, the other finds it in progress; never a second copy or a second revision.
    const results = await Promise.allSettled([client.updateRepository(id, { commandId: newCommandId() }), client.updateRepository(id, { commandId: newCommandId() })]);
    const accepted = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
    expect(accepted.length).toBeGreaterThan(0);
    for (const result of results) if (result.status === 'rejected') expect((result.reason as { status?: number }).status).toBe(409);

    // Every snapshot read while the worker installs the copy shows the old commit with the old revisions or the new one with the new.
    const seen = new Set<string>();
    await expect.poll(async () => {
      const current = await client.getProject(id);
      const update = current.repositoryUpdate;
      seen.add(`${current.repositorySource!.snapshot.commit}:${revisionsOf(current)['replica-1']}:${revisionsOf(current)['base-1']}`);
      return accepted.every((receipt) => !update || update.updateId !== receipt.refs.repositoryImportId || update.status !== 'updating')
        && current.repositorySource!.snapshot.commit === newCommit;
    }, { timeout: 60_000, interval: 50 }).toBe(true);
    expect([...seen].every((entry) => entry === `${oldCommit}:1:1` || entry === `${newCommit}:2:1`), [...seen].join(', ')).toBe(true);

    const after = await client.getProject(id);
    expect(revisionsOf(after)).toEqual({ 'replica-1': '2', 'replica-2': '2', 'uso-1': '1', 'base-1': '1' });
    expect((after.roadmap!.proposal!.targetRevisionHistory ?? []).map((entry) => [entry.target.id, entry.target.revision, entry.supersededByRevision]))
      .toEqual([['replica-1', '1', '2'], ['replica-2', '1', '2']]);
    expect(after.roadmap!.status).toBe('approved');
    expect(after.roadmap!.version).toBe(before.roadmap!.version + 1);
    // learned and the granted access stay; the current mastery of the new revision has to be shown again.
    expect(nodeOf(after, 'replica')).toMatchObject({ progress: 'learned', learnedTargetCount: 2, reconfirmTargetIds: ['replica-1', 'replica-2'] });
    expect(nodeOf(after, 'uso').availability).toBe(nodeOf(before, 'uso').availability);
    expect(after.focus.access).toEqual(before.focus.access);
    // The evidence stays on the revision it was collected on: a level 1 and a level 2 pass on each code-linked target.
    const evaluated = (after.exercises ?? []).filter((exercise) => exercise.targetId.startsWith('replica'));
    expect(evaluated.length).toBe(4);
    expect(evaluated.every((exercise) => exercise.phase === 'evaluated' && exercise.targetRevision === '1')).toBe(true);

    // One fact carries the new copy and the new revisions together.
    const events: ProjectEvent[] = [];
    for (let before: number | undefined; ;) {
      const page = await client.getProjectEventHistory(id, before, 100);
      events.push(...page.events);
      if (page.nextBefore === null) break;
      before = page.nextBefore;
    }
    const facts = events.filter((event) => event.type === 'repository_update_completed' && (event.data as ProjectSnapshot).repositoryUpdate?.status === 'updated');
    expect(facts).toHaveLength(1);
    const fact = facts[0]!.data as ProjectSnapshot;
    expect(fact.repositorySource!.snapshot.commit).toBe(newCommit);
    expect(facts[0]?.refs.snapshotId).toBe(after.repositorySource?.snapshot.snapshotId);
    expect(fact.roadmap?.version).toBe(after.roadmap?.version);
    expect(revisionsOf(fact)).toEqual({ 'replica-1': '2', 'replica-2': '2', 'uso-1': '1', 'base-1': '1' });
    // The new revisions start their own memory at that fact.
    const memory = await database.pool.query<{ target_id: string; target_revision: string }>('SELECT target_id, target_revision FROM memory_snapshots WHERE project_id = $1 AND event_id = $2 ORDER BY target_id', [id, facts[0]!.eventId]);
    expect(memory.rows.map((row) => [row.target_id, row.target_revision])).toEqual([['replica-1', '2'], ['replica-2', '2']]);

    // Items of the superseded revisions leave the pool with revision_changed and are regenerated on the current revision; general items stay.
    const retired = await database.pool.query<{ item_id: string; reason: string; new_revision: string | null }>('SELECT item_id, reason, new_revision FROM exercise_item_retirements WHERE project_id = $1 ORDER BY item_id', [id]);
    const byItem = (left: (string | null)[], right: (string | null)[]): number => (left[0]! < right[0]! ? -1 : left[0]! > right[0]! ? 1 : 0);
    expect(retired.rows.map((row) => [row.item_id, row.reason, row.new_revision]).sort(byItem)).toEqual(original.map((item) => [item.itemId, 'revision_changed', '2']).sort(byItem));
    expect(retired.rows.some((row) => general.some((item) => item.itemId === row.item_id))).toBe(false);
    const replacements = (await settled(id)).filter((entry) => entry.replacesItemId && original.some((item) => item.itemId === entry.replacesItemId));
    expect(replacements.map((entry) => entry.replacesItemId).sort()).toEqual(original.map((item) => item.itemId).sort());
    expect(replacements.every((entry) => entry.targetRevision === '2')).toBe(true);

    await passed(id, 'replica-1');
    const reconfirmed = await progress();
    expect(reconfirmed.history).toEqual(firstMilestones);
    expect(reconfirmed.currentMastery).toEqual(expect.arrayContaining([
      { targetId: 'replica-1', revision: '2', state: 'mastered' },
      { targetId: 'replica-2', revision: '2', state: 'to_reconfirm' },
    ]));
    expect(reconfirmed.velocity.firstMilestone.completed.firstMilestones).toBe(2);
    expect(reconfirmed.velocity.context).toMatchObject({
      roadmapVersions: [before.roadmap!.proposal!.version, after.roadmap!.proposal!.version],
      targetRevisions: expect.arrayContaining([
        { targetId: 'replica-1', revision: '1', requiredLevel: 2 },
        { targetId: 'replica-1', revision: '2', requiredLevel: 2 },
      ]),
      repositorySnapshotIds: [before.repositorySource!.snapshot.snapshotId, after.repositorySource!.snapshot.snapshotId].sort(),
    });
  }, 600_000);
});
