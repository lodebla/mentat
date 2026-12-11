// G20: «Impara Mentat» follows the installed build at every start, through the public API.
//
// Reali (integration/mvp): «Impara Mentat» dalla build (G10, `MENTAT_BUILD_INFO_FILE` letto all'avvio, `local:` sotto
// MENTAT_REPOSITORY_ROOT); «Aggiorna» e il suo stato `repositoryUpdate` (G17); confronto dei riferimenti e resoconto per copia
// (G18, `getRepositoryImportReport(projectId, undefined, snapshotId).changeReport`); somministrazioni fissate alla copia (G19);
// `environment.restart()` riavvia davvero web e worker, che rileggono il file di build.
// API usate:
// - snapshot `learnMentat: { follow: 'installed_version' | 'manual', installedVersion, installedCommit, studiedVersion, studiedCommit,
//   notice: null
//     | { kind: 'updated', text: 'Impara Mentat è passato alla versione X: N riferimenti cambiati', reportSnapshotId, changedReferences }
//     | { kind: 'behind', text: 'Stai studiando la versione Y; è installata la X', action: 'Riprova' }
//     | { kind: 'manual', text: 'Il progetto non segue più la versione installata', action: 'Segui la versione installata' } }`;
//   la versione studiata è quella della build che ha prodotto la copia corrente;
// - POST /api/projects/:id/commands/follow_installed_version { commandId } → 202: «Riprova» e «Segui la versione installata»
//   (riallinea alla build installata e, se il progetto era manuale, riattiva il seguito); con un'importazione attiva sulla fonte
//   → 409 { error: 'repository_import_in_progress' } (nessuna coda nascosta);
// - un cambio manuale: `update_repository { commandId, reference }` (G17, riferimento) o `{ commandId, url, reference }` (nuovo: URL);
// - `environment.restart({ learnRepositoryUrl })` riavvia con `MENTAT_LEARN_REPOSITORY_URL` (la sovrascrittura dell'amministratore;
//   `null` la toglie).
// I tre test condividono un ambiente: ciascuno parte dalla build 1.0.0 senza sovrascrittura, e i progetti dei test precedenti sono
// archiviati, così che gli avvii successivi non li riallineino più.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

type Notice =
  | { kind: 'updated'; text: string; reportSnapshotId: string; changedReferences: number }
  | { kind: 'behind'; text: string; action: string }
  | { kind: 'manual'; text: string; action: string };
type LearnMentat = { follow: 'installed_version' | 'manual'; installedVersion: string; installedCommit: string; studiedVersion: string; studiedCommit: string; notice: Notice | null };
type ProviderInput = { model: string; tools?: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };

const JOB_WAIT = { timeout: 60_000 };
const PREPARATION_WAIT = { timeout: 90_000 };
/** The «Impara Mentat» projects of the running test, archived before the next test so that no later start aligns them again. */
const testProjects: string[] = [];
const PASSWORD = 'a-long-g20-password';
const REPLICA_V1 = 'export function applyLag(ms: number) {\n  return ms * 2; // ritardoUno_g20\n}\n';
const REPLICA_V2 = 'export function applyLag(ms: number) {\n  return ms * 3; // ritardoDue_g20\n}\n';
const QUEUE_V1 = 'export const capacity = 10; // codaUno_g20\nexport const name = "coda";\n';
const QUEUE_V2 = 'export const capacity = 20; // codaDue_g20\nexport const name = "coda";\n';
const performanceId = crypto.randomUUID();

let root = '';
let mentat = '';
let buildFile = '';
let providerUrl = '';
let environment: TestEnvironment | undefined;
let cookie = '';
let client: MentatClient;
/** v1.0.0, v1.1.0, v1.2.0 of the Mentat repository; `forkCommit` exists only in the fork. */
const commits = { v100: '', v110: '', v120: '', forkCommit: '' };
const previous = { root: process.env.MENTAT_REPOSITORY_ROOT, build: process.env.MENTAT_BUILD_INFO_FILE, override: process.env.MENTAT_LEARN_REPOSITORY_URL };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
}

function commitVersion(cwd: string, replica: string, queue: string, tag: string): string {
  writeFileSync(join(cwd, 'src', 'replica.ts'), replica);
  writeFileSync(join(cwd, 'src', 'queue.ts'), queue);
  git(cwd, 'add', '-f', '.');
  git(cwd, 'commit', '-m', tag);
  git(cwd, 'tag', tag);
  return git(cwd, 'rev-parse', 'HEAD');
}

function writeBuild(commit: string, version: string): void {
  writeFileSync(buildFile, JSON.stringify({ repositoryUrl: 'local:mentat', commit, version }));
}

function connect(): void {
  cookie = '';
  client = new MentatClient({
    baseUrl: environment!.baseUrl!,
    fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (cookie) headers.set('cookie', cookie);
      const response = await fetch(input, { ...init, headers });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
      return response;
    },
  });
}

// Roadmap with two code references (one per file), items citing the copy, a Reviewer that grades on the copy shown.
const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    const offered = (input.tools ?? []).map((tool) => tool.function.name);
    const content = input.messages.findLast((message) => message.role === 'user')?.content ?? '';
    const text = (typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')).replace(/^<dati_non_attendibili>/, '').replace(/<\/dati_non_attendibili>$/, '').trim();
    const data = text.startsWith('{') ? JSON.parse(text) as { itemId?: string; targetRevision?: string; draft?: object } : {};
    const codeRefs = [{ path: 'src/replica.ts', startLine: 1, endLine: 3 }, { path: 'src/queue.ts', startLine: 1, endLine: 1 }];
    let call: { name: string; args: object } | undefined;
    if (offered.includes('propose_roadmap')) {
      call = { name: 'propose_roadmap', args: {
        version: '1',
        concepts: [{ id: 'replica', title: 'Ritardo e coda', estimatedMinutes: 30, prerequisiteIds: [], codeRefs }],
        targets: [{ id: 'replica-1', conceptId: 'replica', revision: '1', statement: 'Calcolare il ritardo della replica', requiredLevel: 2 }],
        performances: [{ id: performanceId, description: 'Calcolare applyLag in Mentat', conceptIds: ['replica'] }],
      } };
    } else if (offered.includes('refresh_repository_references')) {
      call = { name: 'refresh_repository_references', args: { references: [{ conceptId: 'replica', codeRefs }], operations: [] } };
    } else if (offered.includes('submit_exercise_draft')) {
      call = { name: 'submit_exercise_draft', args: { item: {
        itemId: data.itemId ?? crypto.randomUUID(), knowledgeTarget: 'replica-1', targetRevision: data.targetRevision ?? '1', memoryMeasurement: 'recall',
        difficultyBand: 'intermediate', level: 2, type: 'open_short', prompt: 'Quanto restituisce applyLag(2) nella copia mostrata?',
        codeRefs: [{ path: 'src/replica.ts', startLine: 2, endLine: 2 }], referenceAnswer: 'Restituisce il doppio.',
        evaluation: { criteria: [{ id: 'c1', text: 'Dà il risultato della copia mostrata', measurement: 'recall' }, { id: 'c2', text: 'Spiega la moltiplicazione', measurement: 'recall' }] },
        estimatedDurationSeconds: 90, version: 1, status: 'draft',
      } } };
    } else if (offered.includes('submit_solver_feedback')) {
      call = { name: 'submit_solver_feedback', args: { answer: 'Restituisce il doppio.', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false } };
    } else if (offered.includes('submit_exercise_decision')) {
      call = { name: 'submit_exercise_decision', args: { decision: 'keep', rationale: 'Concorda.', unresolvedSubstantialIssue: false, item: data.draft ?? {} } };
    } else if (offered.includes('submit_verdict')) {
      // Met only when graded on the copy the exercise showed (v1.0.0), never on the newer one.
      const shown = body.includes('ritardoUno_g20') && !body.includes('ritardoDue_g20');
      call = { name: 'submit_verdict', args: { criteria: [{ id: 'c1', met: shown, quote: shown ? 'restituisce 4' : null }, { id: 'c2', met: shown, quote: shown ? 'moltiplica per 2' : null }], misconceptions: [], flags: [] } };
    }
    if (!call) {
      response.writeHead(400).end(`Unexpected provider request: ${input.model} (${offered.join(', ')})`);
      return;
    }
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'g20', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

async function start(commit: string, version: string): Promise<void> {
  writeBuild(commit, version);
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
  connect();
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g20@example.test', username: 'learner', password: PASSWORD, birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'g20-roadmap'], ['exercise_generator', 'g20-exercise'], ['solver', 'g20-solver'], ['reviewer', 'g20-reviewer']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
}

/** A new installed build: the build file changes and web and worker really restart. */
async function install(commit: string, version: string, options: { learnRepositoryUrl?: string | null } = {}): Promise<void> {
  writeBuild(commit, version);
  await environment!.restart(options);
  connect();
  await client.login({ identifier: 'learner', password: PASSWORD });
}

async function learnMentatProject(): Promise<string> {
  const { projectId } = await client.createLearnMentatProject({ commandId: newCommandId() });
  testProjects.push(projectId);
  await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, JOB_WAIT).toBe('completed');
  return projectId;
}

/**
 * Proof that the worker had its chance to act on its own. Whatever it does unasked is decided at its start (the alignment of
 * «Impara Mentat»: candidates listed before the worker is ready, updates accepted right after, then a dispatch) or in its dispatch
 * cycle (every 5 s, cycles never overlap: the re-delivery of accepted work), and the same cycle answers the listing of the local
 * folders. Three listings in a row: the third is answered by a cycle that starts after a whole cycle that itself started after this
 * call, so the absence checked next does not depend on a fixed wait.
 */
async function fullDispatchCycle(): Promise<void> {
  for (let listing = 0; listing < 3; listing += 1) await client.listLocalRepositories();
}

const learnMentat = async (projectId: string) => (await client.getProject(projectId)).learnMentat as unknown as LearnMentat;
const studiedCommit = async (projectId: string) => (await client.getProject(projectId)).repositorySource?.snapshot.commit;
const targetRevision = (snapshot: ProjectSnapshot) => snapshot.roadmap?.proposal?.targets.find((target) => target.id === 'replica-1')?.revision;

function follow(projectId: string): Promise<Response> {
  return fetch(`${environment!.baseUrl}/api/projects/${projectId}/commands/follow_installed_version`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId() }),
  });
}

function changeSource(projectId: string, body: { url?: string; reference: string }): Promise<Response> {
  return fetch(`${environment!.baseUrl}/api/projects/${projectId}/commands/update_repository`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), ...body }),
  });
}

describe('G20 acceptance: «Impara Mentat» segue la versione installata a ogni avvio, dichiarando esiti e scelte del learner', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-g20-'));
    mentat = join(root, 'learner', 'mentat');
    mkdirSync(join(mentat, 'src'), { recursive: true });
    git(mentat, 'init', '-b', 'main');
    git(mentat, 'config', 'user.email', 'release@example.test');
    git(mentat, 'config', 'user.name', 'Release');
    commits.v100 = commitVersion(mentat, REPLICA_V1, QUEUE_V1, 'v1.0.0');
    commits.v110 = commitVersion(mentat, REPLICA_V2, QUEUE_V2, 'v1.1.0');
    commits.v120 = commitVersion(mentat, `${REPLICA_V2}// v1.2.0\n`, QUEUE_V2, 'v1.2.0');
    // A fork with its own commit, and the official ones.
    const fork = join(root, 'learner', 'fork');
    execFileSync('git', ['clone', mentat, fork], { stdio: 'ignore' });
    git(fork, 'config', 'user.email', 'fork@example.test');
    git(fork, 'config', 'user.name', 'Fork');
    commits.forkCommit = commitVersion(fork, `${REPLICA_V2}// fork_g20\n`, QUEUE_V2, 'v1.1.0-fork');
    buildFile = join(root, 'build.json');
    process.env.MENTAT_REPOSITORY_ROOT = root;
    process.env.MENTAT_BUILD_INFO_FILE = buildFile;
    delete process.env.MENTAT_LEARN_REPOSITORY_URL;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Missing controlled provider.');
    providerUrl = `http://127.0.0.1:${address.port}/v1`;
    await start(commits.v100, '1.0.0');
  }, 180_000);

  // Every test starts from build 1.0.0 without the administrator's override, with the folder reachable and the projects of the
  // previous tests archived (an archived project is never aligned at start).
  let first = true;
  beforeEach(async () => {
    if (first) { first = false; return; }
    if (existsSync(`${mentat}-offline`)) renameSync(`${mentat}-offline`, mentat);
    for (const projectId of testProjects.splice(0)) await client.archiveProject(projectId, { commandId: newCommandId() });
    await install(commits.v100, '1.0.0', { learnRepositoryUrl: null });
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) {
      const closed = once(provider, 'close');
      provider.closeAllConnections();
      provider.close();
      await closed;
    }
    for (const [key, value] of [['MENTAT_REPOSITORY_ROOT', previous.root], ['MENTAT_BUILD_INFO_FILE', previous.build], ['MENTAT_LEARN_REPOSITORY_URL', previous.override]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (root) rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it('segue upgrade e downgrade all’avvio con confronto, riconferma e prove fissate, senza interrompere lo studio', async () => {
    const projectId = await learnMentatProject();
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Calcolare applyLag in Mentat' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, JOB_WAIT).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version! });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, JOB_WAIT).toBe('approved');
    const workIds: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const receipt = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 'replica-1', level: 2 });
      if (!receipt.workId) throw new Error('The preparation receipt has no work.');
      workIds.push(receipt.workId);
    }
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return workIds.map((workId) => preparations.find((entry) => entry.workId === workId)?.status);
    }, PREPARATION_WAIT).toEqual(['admitted', 'admitted']);
    const before = await client.getProject(projectId);
    const firstSnapshotId = before.repositorySource!.snapshot.snapshotId;
    const firstRevision = targetRevision(before)!;
    expect(await learnMentat(projectId)).toMatchObject({ follow: 'installed_version', studiedVersion: '1.0.0', installedVersion: '1.0.0', notice: null });
    // Studying: an active session and an exercise administered on v1.0.0, still unanswered.
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: before.focus.activationVersion, nodeId: 'replica' });
    const sessionId = activation.refs.sessionId!;
    // The L1 pass is seeded: the study exercise the code chooses is one of the open L2 items prepared above.
    await seedStudyPass(environment!.databaseUrl, { projectId, targetId: 'replica-1' });
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 'replica-1' });
    const focusBefore = (await client.getProject(projectId)).focus;

    // Upgrade: v1.1.0 installed, the project follows it in the background.
    await install(commits.v110, '1.1.0');
    await expect.poll(() => studiedCommit(projectId), JOB_WAIT).toBe(commits.v110);
    const upgraded = await learnMentat(projectId);
    expect(upgraded).toMatchObject({ follow: 'installed_version', studiedVersion: '1.1.0', installedVersion: '1.1.0', installedCommit: commits.v110 });
    expect(upgraded.notice).toMatchObject({ kind: 'updated', text: 'Impara Mentat è passato alla versione 1.1.0: 2 riferimenti cambiati', changedReferences: 2 });
    // The report the notice opens is G18's comparison of the two copies.
    const report = await client.getRepositoryImportReport(projectId, undefined, (upgraded.notice as Extract<Notice, { kind: 'updated' }>).reportSnapshotId);
    expect(report.commit).toBe(commits.v110);
    expect(report.changeReport).toMatchObject({ previousSnapshotId: firstSnapshotId });
    expect(report.changeReport!.references.map(({ reference }) => reference.path).sort()).toEqual(['src/queue.ts', 'src/replica.ts']);
    // G17: the code-linked target is renewed; the exercise already administered stays pinned to v1.0.0 (G19).
    const afterUpgrade = await client.getProject(projectId);
    expect(Number(targetRevision(afterUpgrade))).toBe(Number(firstRevision) + 1);
    await expect(client.readRepositoryFile(projectId, 'src/replica.ts')).resolves.toMatchObject({ content: REPLICA_V2 });
    // Not interrupted: same session, same activation, the exercise still waits for the answer on the copy it showed.
    expect(afterUpgrade.focus).toMatchObject({ activeSessionId: sessionId, activationVersion: focusBefore.activationVersion });
    expect(afterUpgrade.status).toBe('ready');
    const pinned = await client.getExercise(projectId, exerciseId);
    expect(pinned.phase).toBe('awaiting_answer');
    expect(pinned.item?.snapshotId).toBe(firstSnapshotId);
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: 'applyLag(2) restituisce 4: moltiplica per 2' } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, JOB_WAIT).toBe('evaluated');
    const evaluated = await client.getExercise(projectId, exerciseId);
    if (evaluated.phase !== 'evaluated') throw new Error('Not evaluated.');
    expect(evaluated.evidence).toMatchObject({ outcome: 'pass', snapshotId: firstSnapshotId });
    expect(evaluated.targetRevision).toBe(firstRevision);

    // A restart with the same build changes nothing.
    const upgradeId = (await client.getProject(projectId)).repositoryUpdate!.updateId;
    await install(commits.v110, '1.1.0');
    await fullDispatchCycle();
    expect((await client.getProject(projectId)).repositoryUpdate!.updateId).toBe(upgradeId);
    expect(await studiedCommit(projectId)).toBe(commits.v110);

    // Downgrade: the same flow back to v1.0.0.
    await install(commits.v100, '1.0.0');
    await expect.poll(() => studiedCommit(projectId), JOB_WAIT).toBe(commits.v100);
    const downgraded = await learnMentat(projectId);
    expect(downgraded).toMatchObject({ follow: 'installed_version', studiedVersion: '1.0.0', installedVersion: '1.0.0' });
    expect(downgraded.notice).toMatchObject({ kind: 'updated', text: 'Impara Mentat è passato alla versione 1.0.0: 2 riferimenti cambiati' });
    expect(Number(targetRevision(await client.getProject(projectId)))).toBe(Number(firstRevision) + 2);
    await expect(client.readRepositoryFile(projectId, 'src/replica.ts')).resolves.toMatchObject({ content: REPLICA_V1 });
    // Every copy stays readable with its own report.
    expect((await client.getRepositoryImportReport(projectId, undefined, firstSnapshotId)).commit).toBe(commits.v100);
  }, 900_000);

  it('un fallimento conserva la copia, lo dichiara e non riprova da solo; avvio successivo e «Riprova» riallineano; una fonte occupata non accoda nulla', async () => {
    const projectId = await learnMentatProject();

    // The repository is unreachable when v1.1.0 is installed: the automatic update fails.
    renameSync(mentat, `${mentat}-offline`);
    await install(commits.v110, '1.1.0');
    await expect.poll(async () => (await client.getProject(projectId)).repositoryUpdate?.status ?? null, JOB_WAIT).toMatch(/^(failed|reference_missing)$/);
    const failedId = (await client.getProject(projectId)).repositoryUpdate!.updateId;
    expect(await studiedCommit(projectId)).toBe(commits.v100);
    await expect(client.readRepositoryFile(projectId, 'src/replica.ts')).resolves.toMatchObject({ content: REPLICA_V1 });
    expect(await learnMentat(projectId)).toMatchObject({
      follow: 'installed_version', studiedVersion: '1.0.0', installedVersion: '1.1.0',
      notice: { kind: 'behind', text: 'Stai studiando la versione 1.0.0; è installata la 1.1.0', action: 'Riprova' },
    });

    // Reachable again, but no automatic retry until the next start.
    renameSync(`${mentat}-offline`, mentat);
    await fullDispatchCycle();
    expect((await client.getProject(projectId)).repositoryUpdate!.updateId).toBe(failedId);
    expect(await studiedCommit(projectId)).toBe(commits.v100);

    // The next start tries again on its own.
    await install(commits.v110, '1.1.0');
    await expect.poll(() => studiedCommit(projectId), JOB_WAIT).toBe(commits.v110);
    expect((await client.getProject(projectId)).repositoryUpdate!.updateId).not.toBe(failedId);
    expect((await learnMentat(projectId)).notice).toMatchObject({ kind: 'updated', text: expect.stringMatching(/^Impara Mentat è passato alla versione 1\.1\.0: \d+ riferimenti cambiati$/) });

    // A busy source: «Aggiorna» is accepted while the worker is down, then v1.2.0 is installed.
    await environment!.stopWorkersGracefully();
    await client.updateRepository(projectId, { commandId: newCommandId() });
    const manualId = (await client.getProject(projectId)).repositoryUpdate!.updateId;
    // «Riprova» on a busy source is refused, not queued.
    const refused = await follow(projectId);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: 'conflict', conflictType: 'repository_import_in_progress' });
    await install(commits.v120, '1.2.0');
    // The learner's «Aggiorna» runs («Già aggiornato» on the fixed commit); no concurrent or hidden automatic update follows it.
    await expect.poll(async () => (await client.getProject(projectId)).repositoryUpdate?.status ?? null, JOB_WAIT).toBe('up_to_date');
    await fullDispatchCycle();
    expect((await client.getProject(projectId)).repositoryUpdate!.updateId).toBe(manualId);
    expect(await studiedCommit(projectId)).toBe(commits.v110);
    expect(await learnMentat(projectId)).toMatchObject({ studiedVersion: '1.1.0', installedVersion: '1.2.0', notice: { kind: 'behind', text: 'Stai studiando la versione 1.1.0; è installata la 1.2.0', action: 'Riprova' } });

    // «Riprova» realigns explicitly.
    const retried = await follow(projectId);
    expect(retried.status).toBe(202);
    await expect.poll(() => studiedCommit(projectId), JOB_WAIT).toBe(commits.v120);
    expect(await learnMentat(projectId)).toMatchObject({ follow: 'installed_version', studiedVersion: '1.2.0', notice: { kind: 'updated' } });
  }, 900_000);

  it('un cambio manuale di riferimento o URL esce dal seguito e lo dichiara; la sovrascrittura dell’URL vale solo per chi segue; «Segui la versione installata» riallinea', async () => {
    const following = await learnMentatProject();
    const byReference = await learnMentatProject();
    const byUrl = await learnMentatProject();

    // Manual choices: an older tag of the same repository, and the fork.
    expect((await changeSource(byReference, { reference: 'v1.0.0' })).status).toBe(202);
    expect((await changeSource(byUrl, { url: 'local:fork', reference: 'v1.1.0-fork' })).status).toBe(202);
    await expect.poll(() => studiedCommit(byUrl), JOB_WAIT).toBe(commits.forkCommit);
    for (const projectId of [byReference, byUrl]) {
      await expect.poll(async () => (await learnMentat(projectId)).follow, JOB_WAIT).toBe('manual');
      expect((await learnMentat(projectId)).notice).toEqual({ kind: 'manual', text: 'Il progetto non segue più la versione installata', action: 'Segui la versione installata' });
    }
    expect((await learnMentat(following)).follow).toBe('installed_version');
    const manualUpdates = await Promise.all([byReference, byUrl].map(async (projectId) => (await client.getProject(projectId)).repositoryUpdate?.updateId ?? null));

    // A new build with the administrator's URL override: it applies to the project that follows, not to the manual ones.
    await install(commits.v110, '1.1.0', { learnRepositoryUrl: 'local:fork' });
    await expect.poll(() => studiedCommit(following), JOB_WAIT).toBe(commits.v110);
    expect((await client.getProject(following)).repositorySource).toMatchObject({ url: 'local:fork' });
    await fullDispatchCycle();
    expect((await client.getProject(byReference)).repositorySource).toMatchObject({ url: 'local:mentat', ref: 'refs/tags/v1.0.0' });
    expect(await studiedCommit(byReference)).toBe(commits.v100);
    expect((await client.getProject(byUrl)).repositorySource).toMatchObject({ url: 'local:fork', ref: 'refs/tags/v1.1.0-fork' });
    expect(await studiedCommit(byUrl)).toBe(commits.forkCommit);
    expect(await Promise.all([byReference, byUrl].map(async (projectId) => (await client.getProject(projectId)).repositoryUpdate?.updateId ?? null))).toEqual(manualUpdates);
    expect((await learnMentat(byReference)).follow).toBe('manual');

    // «Segui la versione installata»: following again, on the installed build and the overridden URL.
    expect((await follow(byReference)).status).toBe(202);
    await expect.poll(() => studiedCommit(byReference), JOB_WAIT).toBe(commits.v110);
    expect((await client.getProject(byReference)).repositorySource).toMatchObject({ url: 'local:fork', ref: commits.v110 });
    expect(await learnMentat(byReference)).toMatchObject({ follow: 'installed_version', studiedVersion: '1.1.0', installedVersion: '1.1.0' });
    // And from then on it follows the next build at start.
    await install(commits.v120, '1.2.0', { learnRepositoryUrl: 'local:fork' });
    await expect.poll(() => studiedCommit(byReference), JOB_WAIT).toBe(commits.v120);
    expect(await studiedCommit(byUrl)).toBe(commits.forkCommit);
  }, 900_000);
});
