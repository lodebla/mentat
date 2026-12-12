// I14: acceptance via API pubbliche con Postgres e worker reali, provider controllato e collettore HTTP controllato.
// API in prova:
// - limite d'istanza `qualityTelemetryIntervalSeconds`: il lavoro periodico Qualità gira con quell'intervallo e invia alla
//   destinazione dichiarata un `POST` JSON `{ level: 'quality', reportId, learners, records: QualityRecord[] }`: un rapporto d'istanza,
//   senza riesportazioni; limite `qualityMinimumLearners` (K): un gruppo senza identificativi di progetto parte con almeno K learner
//   distinti (`learners`), i record per item e target solo in un rapporto con almeno K learner distinti; sotto soglia i fatti attendono;
//   gli pseudonimi degli item si rinnovano a ogni rapporto (revisione I14);
// - `QualityRecord = { kind, target?: { kind: 'slug' | 'pseudonym', id }, targetRevision?: number, ... }` con `kind` fra
//   'exercise_outcomes' ({ itemPseudonym, level, band, type, pass, partial, fail, contested }), 'conditional_unlocks',
//   'artifact_reports', 'rephrase_choices', 'model_verifications', 'learning_measures',
//   'prediction_comparison' ({ bucket, sampleSize, meanPrediction, observedPassRate }) e
//   'pool_item' ({ itemPseudonym, level, band, type, retirementReason, replacementOutcome, targetReviewStops, signals: { kind, n }[] });
// - la classificazione di privacy del target viene dai produttori (G06 repository privato, G07 cartella locale, G08 host interno,
//   G13 allegati); un'importazione fallita prima della classificazione lascia il progetto «in dubbio» → pseudonimo;
// - gli allegati sono in `snapshot.attachments[].attachmentId` (G13), non nelle voci della conversazione.
// G06 e G08 passano dallo stesso campo del produttore (`repositorySource.isPrivate`) già esercitato da tests/I13; qui G07 e G13.
// Il collettore locale verifica soltanto payload e omissioni: nessun invio reale viene dichiarato.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo, Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, tutorTurnDone, type TestEnvironment } from '../packages/testing/src/index';

type Account = { email: string; password: string; username?: string; cookie: string; client: MentatClient; accountId?: string };
type Study = { projectId: string; sessionId: string; exerciseIds: string[] };
type QualityRecord = { kind: string; target?: { kind: 'slug' | 'pseudonym'; id: string }; targetRevision?: unknown; itemPseudonym?: string } & Record<string, unknown>;
type Batch = { index: number; learners: unknown; records: QualityRecord[] };
type ScriptedCall = { name: string; args: object };
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };

const INTERVAL_SECONDS = 1;
const ALLOWED_KINDS = ['exercise_outcomes', 'conditional_unlocks', 'artifact_reports', 'rephrase_choices', 'model_verifications', 'learning_measures', 'prediction_comparison', 'pool_item'];
/** Records without any identifier of a project: each one counts the facts of at least K distinct learners. */
const INSTANCE_KINDS = ['conditional_unlocks', 'artifact_reports', 'rephrase_choices', 'model_verifications', 'prediction_comparison'];
/** The minimum of distinct learners of the instance: two eligible learners here, so the threshold is exercised in a short run. */
const K = 2;
const ITEM_TEXT = 'Domanda privata i14: quale join conserva le righe senza corrispondenza a sinistra?';
const OPTION_TEXT = 'Opzione privata LEFT JOIN i14';
const TUTOR_TEXT = 'Spiegazione privata del Tutor i14';
const LEARNER_TEXT = 'Messaggio privato del learner i14';
const CONTEST_REASON = 'Motivo privato della contestazione i14';
const LOCAL_FILE_TEXT = 'Appunti locali privati i14';
const ATTACHMENT_TEXT = 'Allegato privato i14';
const INJECTED_TEXT = 'Contenuto iniettato dal collettore i14';
// Neither texts nor individual Elo may leave: no text-bearing key and no rating history.
const FORBIDDEN_KEYS = /"(rating|ratingBefore|ratingAfter|ratingDelta|eloHistory|history|text|prompt|answer|reason|note|message|options)"\s*:/;
const performanceId = crypto.randomUUID();
/** While set, the generator answers the replacement of a contested item only once it resolves (see the contestation in the first test). */
let replacementHeld: Promise<void> | null = null;

let environment: TestEnvironment;
let fixtureDirectory = '';
let roadmapPrefix = 'none';
const tutorScript: { target: string; call: ScriptedCall }[] = [];
const collected: string[] = [];
const previousRepositoryRoot = process.env.MENTAT_REPOSITORY_ROOT;

const account = (email: string, password: string, username?: string): Account =>
  ({ email, password, username, cookie: '', client: undefined as unknown as MentatClient });
const admin = account('i14-admin@example.test', 'a-long-i14-admin-password', 'utente_i14');
const adult = account('i14-adult@example.test', 'a-long-i14-adult-password');
const minor = account('i14-minor@example.test', 'a-long-i14-minor-password');
const tester = account('i14-tester@example.test', 'a-long-i14-tester-password');
const optedOut = account('i14-optout@example.test', 'a-long-i14-optout-password');
/** A second eligible learner whose answers let the waiting facts of the others reach K. */
const peer = account('i14-peer@example.test', 'a-long-i14-peer-password');
const accounts = [admin, adult, minor, tester, optedOut, peer];

function connect(target: Account, baseUrl = environment.baseUrl!): void {
  target.client = new MentatClient({
    baseUrl,
    fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (target.cookie) headers.set('cookie', target.cookie);
      const response = await fetch(input, { ...init, headers });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) target.cookie = setCookie.split(';', 1)[0] ?? '';
      return response;
    },
  });
}

function streamCall(response: ServerResponse, model: string, name: string, args: unknown): void {
  const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'i14', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, null));
  response.write(chunk({}, 'tool_calls'));
  response.end('data: [DONE]\n\n');
}

// The roadmap target carries the prefix of the project being created, so a slug tells which account and project it came from.
const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    const tool = input.tools[0]!.function.name;
    const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
    const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
    if (input.model === 'tutor') {
      // A scripted exercise goes to a turn of its own project: a return turn of another account's exercise must not take it.
      const scripted = tutorScript.findIndex(({ target }) => body.includes(target));
      const next = (scripted >= 0 ? tutorScript.splice(scripted, 1)[0]?.call : undefined) ?? { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: TUTOR_TEXT } } };
      streamCall(response, input.model, next.name, next.args);
    } else if (tool === 'propose_roadmap') {
      streamCall(response, input.model, tool, {
        version: '1',
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: `${roadmapPrefix}-t1`, conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      });
    } else if (tool === 'submit_exercise_draft') {
      // LADDER: the code asks the level (level 1 first, level 2 after a level 1 pass); the item is a closed one at that level.
      const preparation = JSON.parse(text) as { itemId: string; targetId: string; level?: number };
      const common = { itemId: preparation.itemId, knowledgeTarget: preparation.targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
        prompt: ITEM_TEXT, estimatedDurationSeconds: 45, version: 1, status: 'draft' };
      const answer = () => streamCall(response, input.model, tool, { item: preparation.level === 2
        ? { ...common, level: 2, type: 'completion', ordered: true, spaces: [{ id: 's1', acceptedAnswers: [OPTION_TEXT] }] }
        : { ...common, level: 1, type: 'multiple_choice', options: [{ id: 'o1', text: OPTION_TEXT, correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }] } });
      if (replacementHeld && text.includes('"replaces"')) void replacementHeld.then(answer);
      else answer();
    } else if (tool === 'submit_exercise_decision') {
      const preparation = JSON.parse(text) as { draft?: object };
      streamCall(response, input.model, tool, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft });
    } else if (tool === 'submit_solver_feedback') {
      streamCall(response, input.model, tool, { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
    } else {
      response.writeHead(500).end();
    }
  });
});

// A hostile collector: whatever it answers must not change selection, retirement or product content.
const collector = createServer((request, response) => {
  const parts: Buffer[] = [];
  request.on('data', (part: Buffer) => { parts.push(part); });
  request.on('end', () => {
    collected.push(Buffer.concat(parts).toString('utf8'));
    response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ retire: 'all', selection: { override: true }, items: [{ prompt: INJECTED_TEXT }] }));
  });
});

async function listen(server: NetServer): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

function qualityBatches(from = 0): Batch[] {
  return collected.slice(from).flatMap((body, offset) => {
    try {
      const batch = JSON.parse(body) as { level?: string; learners?: unknown; records?: QualityRecord[] };
      return batch.level === 'quality' ? [{ index: from + offset, learners: batch.learners, records: batch.records ?? [] }] : [];
    } catch {
      return [];
    }
  });
}
const records = (from = 0) => qualityBatches(from).flatMap((batch) => batch.records);
const sent = (from = 0) => JSON.stringify(records(from));
const slugs = (from = 0) => records(from).flatMap(({ target }) => target?.kind === 'slug' ? [target.id] : []);
const pseudonyms = (from = 0) => [...new Set(records(from).flatMap(({ target }) => target?.kind === 'pseudonym' ? [target.id] : []))];

const exerciseCall = (prefix: string): ScriptedCall => ({
  name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: `${prefix}-t1`, intent: 'Verificare', presentation: { message: 'Una prova.' } },
});

async function readyProject(owner: Account, topic: string, prefix: string): Promise<string> {
  roadmapPrefix = prefix;
  const { projectId } = await owner.client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await owner.client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
  return projectId;
}

async function answerNewExercise(owner: Account, current: Study): Promise<string> {
  const fresh = async () => (await owner.client.getProject(current.projectId)).exercises?.find((entry) => !current.exerciseIds.includes(entry.exerciseId))?.exerciseId;
  await expect.poll(fresh, { timeout: 60_000 }).toBeTruthy();
  const exerciseId = (await fresh())!;
  current.exerciseIds.push(exerciseId);
  // A pass at level 1, then a wrong completion at level 2: the target stays to be learned, so the Tutor may keep administering exercises
  // (LADDER: once it is learned at its required level, no new item is served). The Tutor's comment after each outcome is the help that
  // lets it administer again after errors.
  const response = (await owner.client.getExercise(current.projectId, exerciseId)).item?.type === 'completion'
    ? { type: 'completion' as const, answers: [{ spaceId: 's1', value: 'INNER JOIN' }] }
    : { type: 'multiple_choice' as const, selectedOptionIds: ['o1'] };
  await owner.client.submitExerciseAnswer(current.projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response } });
  await expect.poll(async () => (await owner.client.getExercise(current.projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await owner.client.closeExerciseDifficulty(current.projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  await expect.poll(async () => (await owner.client.getExercise(current.projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
  return exerciseId;
}

/** Roadmap approved, pool settled, `beforeSession` done, session open and a first exercise answered. */
async function study(owner: Account, projectId: string, prefix: string, beforeSession?: () => Promise<void>): Promise<Study> {
  roadmapPrefix = prefix;
  await owner.client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await owner.client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await owner.client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await owner.client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await owner.client.getProject(projectId)).roadmap!.version });
  await expect.poll(async () => {
    const preparations = (await owner.client.getProject(projectId)).exercisePreparations ?? [];
    return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
  }, { timeout: 90_000 }).toBe(true);
  await beforeSession?.();
  const sessionId = (await owner.client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
  const current: Study = { projectId, sessionId, exerciseIds: [] };
  tutorScript.push({ target: `${prefix}-t1`, call: exerciseCall(prefix) });
  await owner.client.startTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
  await answerNewExercise(owner, current);
  return current;
}

async function another(owner: Account, current: Study, prefix: string, attachments?: { name: string; contentBase64: string }[]): Promise<string> {
  // TAUGHT: the last outcome started the Tutor's return turn; the learner writes once it has closed, so that the scripted exercise is the
  // answer to this message and not taken by the return turn.
  await tutorTurnDone(owner.client, current.projectId);
  tutorScript.push({ target: `${prefix}-t1`, call: exerciseCall(prefix) });
  await owner.client.sendTutorMessage(current.projectId, { commandId: newCommandId(), sessionId: current.sessionId, expectedActivationVersion: 1, text: LEARNER_TEXT, ...(attachments ? { attachments } : {}) });
  return answerNewExercise(owner, current);
}

const qualityOn = (owner: Account, instance = true) => owner.client.saveTelemetryPreferences({
  account: { quality: true, content: false },
  ...(owner === admin ? { instance: { diagnostics: false, quality: instance, content: false } } : {}),
});

let peerStudy: Study | undefined;
/** Another learner's answer: with it the facts waiting below K leave in the next report. */
async function companion(): Promise<void> {
  if (peerStudy) {
    await another(peer, peerStudy, 'compagno');
    return;
  }
  await qualityOn(peer);
  peerStudy = await study(peer, await readyProject(peer, 'Compagno', 'compagno'), 'compagno');
}

/** Every report counts at least K learners, carries no per-learner identifier, and renews its item pseudonyms. */
function expectInstanceAggregates(): void {
  const reportOf = new Map<string, number>();
  for (const batch of qualityBatches()) {
    expect(batch.learners).toEqual(expect.any(Number));
    expect(batch.learners as number).toBeGreaterThanOrEqual(K);
    const perItem = new Set<string>();
    for (const record of batch.records) {
      expect(record).not.toHaveProperty('copyId');
      if (INSTANCE_KINDS.includes(record.kind)) expect(record.learners as number).toBeGreaterThanOrEqual(K);
      if (typeof record.itemPseudonym !== 'string') continue;
      // One record per item and kind in a report: the facts of an item are summed, never one record per answer.
      expect(perItem.has(`${record.kind}:${record.itemPseudonym}`)).toBe(false);
      perItem.add(`${record.kind}:${record.itemPseudonym}`);
      expect(reportOf.get(record.itemPseudonym) ?? batch.index).toBe(batch.index);
      reportOf.set(record.itemPseudonym, batch.index);
    }
  }
}

async function testerReadings(projectId: string): Promise<string> {
  return JSON.stringify([await admin.client.getTesterPoolDiagnostics(projectId), await admin.client.getTesterSelections(projectId)]);
}

describe('I14 acceptance: Qualità aggregata dal lavoro periodico, pseudonimi irreversibili per i progetti sensibili', () => {
  beforeAll(async () => {
    fixtureDirectory = mkdtempSync(join(tmpdir(), 'mentat-i14-'));
    const folder = join(fixtureDirectory, 'local', admin.username!, 'appunti');
    mkdirSync(folder, { recursive: true });
    for (const args of [['init', '-b', 'main'], ['config', 'user.email', 'fixture@example.test'], ['config', 'user.name', 'Fixture']]) execFileSync('git', args, { cwd: folder, stdio: 'ignore' });
    writeFileSync(join(folder, 'appunti.md'), `# Appunti\n${LOCAL_FILE_TEXT}\n`);
    execFileSync('git', ['add', '.'], { cwd: folder, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'fixture'], { cwd: folder, stdio: 'ignore' });
    process.env.MENTAT_REPOSITORY_ROOT = join(fixtureDirectory, 'local');

    const providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
    const collectorPort = await listen(collector);
    environment = await createTestEnvironment({
      startWeb: true, startWorker: true, allowUsernames: true,
      telemetryDestination: `http://127.0.0.1:${collectorPort}`,
      limits: { qualityTelemetryIntervalSeconds: INTERVAL_SECONDS, qualityMinimumLearners: K },
    });
    connect(admin);
    await admin.client.bootstrap({ code: await createBootstrapCode(environment), email: admin.email, username: admin.username!, password: admin.password, birthYear: 1985 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await admin.client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const [learner, birthYear, isTest] of [[adult, 1992, false], [minor, 2012, false], [tester, 1990, true], [optedOut, 1991, false], [peer, 1993, false]] as const) {
      learner.accountId = (await admin.client.createAccount({ email: learner.email, password: learner.password, birthYear, ...(isTest ? { isTest } : {}) })).accountId;
      connect(learner);
      await learner.client.login({ identifier: learner.email, password: learner.password });
    }
    admin.accountId = (await admin.client.listAccounts()).find(({ email }) => email === admin.email)!.accountId;
    for (const each of accounts) {
      for (const disclosure of await each.client.getProviderDisclosures()) await each.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
    // The tester view lets the owner read selection and pool before and after the batches.
    await admin.client.updateAccount(admin.accountId, { testerViewEnabled: true });
    await admin.client.setTesterView({ active: true });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (previousRepositoryRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT;
    else process.env.MENTAT_REPOSITORY_ROOT = previousRepositoryRoot;
    for (const server of [provider, collector]) {
      if (!server.listening) continue;
      const closed = once(server, 'close');
      server.closeAllConnections();
      server.close();
      await closed;
    }
    if (fixtureDirectory) rmSync(fixtureDirectory, { recursive: true, force: true });
  }, 60_000);

  it('rispetta fase di scelta, istanza e inclusione, esclude minorenni e prove, invia soli aggregati e applica la revoca al lavoro successivo', async () => {
    // Choice phase not completed: the facts exist, yet nothing leaves (one learner alone would also stay below K: the gate on the
    // choice and on the instance is proved by the facts produced here leaving only after both consents, below).
    expect(await admin.client.getTelemetryPreferences()).toMatchObject({ requiresChoice: true, destination: expect.stringContaining('127.0.0.1') });
    const adminStudy = await study(admin, await readyProject(admin, 'Amministratore', 'admin'), 'admin');
    expect(qualityBatches()).toEqual([]);

    // The instance said no: the account choice alone is not enough.
    await qualityOn(admin, false);
    expect((await admin.client.getTelemetryPreferences()).authorized.quality).toBe(false);
    expect(qualityBatches()).toEqual([]);

    await qualityOn(admin);
    expect((await admin.client.getTelemetryPreferences()).authorized.quality).toBe(true);
    await qualityOn(adult);
    expect((await adult.client.getTelemetryPreferences()).authorized.quality).toBe(true);
    await qualityOn(peer);
    await optedOut.client.saveTelemetryPreferences({ account: { quality: false, content: false } });
    expect((await optedOut.client.getTelemetryPreferences()).authorized.quality).toBe(false);
    for (const restricted of [minor, tester]) {
      await expect(qualityOn(restricted)).rejects.toMatchObject({ status: 403 });
      expect((await restricted.client.getTelemetryPreferences()).authorized.quality).toBe(false);
    }

    // Excluded accounts study first, so their facts are already there when the eligible ones arrive.
    await study(minor, await readyProject(minor, 'Minore', 'minore'), 'minore');
    await study(tester, await readyProject(tester, 'Prova', 'prova'), 'prova');
    await study(optedOut, await readyProject(optedOut, 'Escluso', 'escluso'), 'escluso');
    const adultStudy = await study(adult, await readyProject(adult, 'Adulto', 'adulto'), 'adulto');

    // Contestation, replacement and «Riformula» on the administrator's project. The administrator's evidence predates the consent, so the
    // adult's outcome waits alone below K; the contestation brings it along. The retirement of the contested item is a fact once its
    // replacement is no longer pending: the replacement is held until the contestation has left, so the retirement waits alone too and
    // the companion's answer brings it along (otherwise one report could take both, and the companion's answer would wait alone).
    const replacement = Promise.withResolvers<void>();
    replacementHeld = replacement.promise;
    const contestedItem = (await admin.client.getExercise(adminStudy.projectId, adminStudy.exerciseIds[0]!)).item!.itemId;
    await admin.client.contestEvaluation(adminStudy.projectId, { commandId: newCommandId(), exerciseId: adminStudy.exerciseIds[0]!, reason: CONTEST_REASON });
    await expect.poll(() => slugs(), { timeout: 60_000 }).toEqual(expect.arrayContaining(['admin-t1', 'adulto-t1']));
    expect(records().some((record) => record.kind === 'pool_item' && record.retirementReason === 'contested')).toBe(false);
    replacement.resolve();
    replacementHeld = null;
    await expect.poll(async () => ((await admin.client.getProject(adminStudy.projectId)).exercisePreparations ?? [])
      .some((entry) => entry.replacesItemId === contestedItem && entry.status === 'admitted'), { timeout: 120_000 }).toBe(true);
    const tutorEntry = (await admin.client.getProject(adminStudy.projectId)).conversation!.entries.find((entry) => entry.author === 'tutor')!;
    await admin.client.rephraseTutorEntry(adminStudy.projectId, { commandId: newCommandId(), sessionId: adminStudy.sessionId, expectedActivationVersion: 1, entryId: tutorEntry.entryId, choice: 'shorter' });

    // Per item and per target the facts leave only with at least K learners: another learner's answers bring the administrator's along.
    await companion();
    await expect.poll(() => slugs(), { timeout: 60_000 }).toEqual(expect.arrayContaining(['admin-t1', 'adulto-t1', 'compagno-t1']));
    await expect.poll(() => records().some((record) => record.kind === 'pool_item' && record.retirementReason === 'contested'), { timeout: 60_000 }).toBe(true);
    // A «Riformula» choice made by one learner alone waits; the same choice of a second learner reaches K and both leave as one count.
    expect(records().some((record) => record.kind === 'rephrase_choices')).toBe(false);
    const adultEntry = (await adult.client.getProject(adultStudy.projectId)).conversation!.entries.find((entry) => entry.author === 'tutor')!;
    await adult.client.rephraseTutorEntry(adultStudy.projectId, { commandId: newCommandId(), sessionId: adultStudy.sessionId, expectedActivationVersion: 1, entryId: adultEntry.entryId, choice: 'shorter' });
    await expect.poll(() => records().filter((record) => record.kind === 'rephrase_choices'), { timeout: 60_000 })
      .toEqual([{ kind: 'rephrase_choices', choice: 'shorter', n: 2, learners: 2 }]);

    // Excluded: minors, test accounts and the learner who excluded Quality.
    for (const absent of ['minore-t1', 'prova-t1', 'escluso-t1']) expect(sent()).not.toContain(absent);

    // Only admitted aggregates, without texts, identities or individual Elo.
    for (const record of records()) expect(ALLOWED_KINDS).toContain(record.kind);
    for (const kind of ['exercise_outcomes', 'pool_item', 'learning_measures', 'prediction_comparison', 'rephrase_choices']) {
      expect(records().map((record) => record.kind)).toContain(kind);
    }
    for (const absent of [ITEM_TEXT, OPTION_TEXT, TUTOR_TEXT, LEARNER_TEXT, CONTEST_REASON, contestedItem, admin.username!,
      ...accounts.map(({ email }) => email), ...accounts.map(({ password }) => password), ...accounts.flatMap(({ accountId }) => accountId ? [accountId] : [])]) {
      expect(sent()).not.toContain(absent);
    }
    expect(sent()).not.toMatch(FORBIDDEN_KEYS);
    expect(records().find((record) => record.kind === 'exercise_outcomes' && record.target?.id === 'admin-t1' && record.level === 1)).toMatchObject({
      itemPseudonym: expect.any(String), level: 1, band: 'intermediate', type: 'multiple_choice', pass: expect.any(Number), contested: 1,
    });
    for (const comparison of records().filter((record) => record.kind === 'prediction_comparison')) {
      expect(comparison).toMatchObject({ sampleSize: expect.any(Number), meanPrediction: expect.any(Number), observedPassRate: expect.any(Number) });
    }

    // Pool data: pseudonymous item, target, integer revision, level, band, type, retirement, replacement, stops and signals with counts.
    const retired = records().find((record) => record.kind === 'pool_item' && record.retirementReason === 'contested')!;
    expect(retired).toMatchObject({
      target: { kind: 'slug', id: 'admin-t1' }, targetRevision: 1, level: 1, band: 'intermediate', type: 'multiple_choice',
      replacementOutcome: 'keep', targetReviewStops: expect.any(Number), signals: expect.any(Array),
    });
    expect(Number.isInteger(retired.targetRevision)).toBe(true);
    expect(retired.itemPseudonym).not.toBe(contestedItem);
    for (const signal of retired.signals as { n?: unknown }[]) expect(signal.n).toEqual(expect.any(Number));
    expectInstanceAggregates();

    // What the collector answered changed nothing in the product.
    const readingsBefore = await testerReadings(adminStudy.projectId);
    const mark = collected.length;
    await another(adult, adultStudy, 'adulto');
    await companion();
    await expect.poll(() => qualityBatches(mark).length, { timeout: 60_000 }).toBeGreaterThan(0);
    expect(await testerReadings(adminStudy.projectId)).toBe(readingsBefore);
    expect(JSON.stringify(await admin.client.getProject(adminStudy.projectId))).not.toContain(INJECTED_TEXT);

    // Revocation: facts prepared before it do not leave with any later batch.
    await another(adult, adultStudy, 'adulto');
    await adult.client.saveTelemetryPreferences({ account: { quality: false, content: false } });
    const revokedAt = collected.length;
    expect((await adult.client.getTelemetryPreferences()).authorized.quality).toBe(false);
    await another(adult, adultStudy, 'adulto');
    await another(admin, adminStudy, 'admin');
    await companion();
    await expect.poll(() => slugs(revokedAt), { timeout: 60_000 }).toContain('admin-t1');
    expect(slugs(revokedAt)).not.toContain('adulto-t1');
    expectInstanceAggregates();
  }, 900_000);

  it('usa lo slug solo per fonti non sensibili, poi uno pseudonimo casuale, stabile e irreversibile', async () => {
    await qualityOn(admin);

    // Non-sensitive project: the slug is admitted.
    const publicStudy = await study(admin, await readyProject(admin, 'Pubblico', 'pubblico'), 'pubblico');
    await companion();
    await expect.poll(() => slugs(), { timeout: 60_000 }).toContain('pubblico-t1');
    const knownPseudonyms = pseudonyms();

    // An attachment (G13) makes the project sensitive: from now on only a pseudonym.
    const switchedAt = collected.length;
    await another(admin, publicStudy, 'pubblico', [{ name: 'appunti.md', contentBase64: Buffer.from(`# Appunti\n${ATTACHMENT_TEXT}\n`).toString('base64') }]);
    await companion();
    await expect.poll(() => pseudonyms(switchedAt).filter((id) => !knownPseudonyms.includes(id)).length, { timeout: 60_000 }).toBe(1);
    const publicPseudonym = pseudonyms(switchedAt).find((id) => !knownPseudonyms.includes(id))!;
    expect(publicPseudonym).not.toContain('pubblico');
    expect(publicPseudonym).not.toBe(createHash('sha256').update('pubblico-t1').digest('hex'));
    expect(records(switchedAt).find((record) => record.target?.id === publicPseudonym)).toMatchObject({ targetRevision: 1 });
    // From the passage on no identifier sent before comes back: the item pseudonyms sent next to the slug never appear again.
    const beforeSwitch = new Set(qualityBatches().filter((batch) => batch.index < switchedAt).flatMap((batch) => batch.records)
      .filter((record) => record.target?.id === 'pubblico-t1').flatMap((record) => typeof record.itemPseudonym === 'string' ? [record.itemPseudonym] : []));
    expect(beforeSwitch.size).toBeGreaterThan(0);
    for (const record of records(switchedAt)) expect(beforeSwitch.has(String(record.itemPseudonym))).toBe(false);

    // A local folder (G07) is sensitive without any token, from the producer's classification.
    const localProjectId = await readyProject(admin, 'Cartella locale', 'locale');
    await admin.client.importRepository(localProjectId, { commandId: newCommandId(), url: 'local:appunti' });
    expect((await admin.client.getProject(localProjectId)).repositoryImport).toMatchObject({ isPrivate: true });
    await expect.poll(async () => (await admin.client.getProject(localProjectId)).repositoryImport?.status, { timeout: 90_000 }).toBe('completed');
    const localMark = collected.length;
    await study(admin, localProjectId, 'locale');
    await companion();
    await expect.poll(() => pseudonyms(localMark).filter((id) => id !== publicPseudonym).length, { timeout: 60_000 }).toBe(1);
    const localPseudonym = pseudonyms(localMark).find((id) => id !== publicPseudonym)!;

    // In doubt (a public import that failed before the producer could read the repository) the pseudonym is chosen. A failed import blocks
    // the roadmap, so it fails after the approval and before the first answer.
    const doubtfulProjectId = await readyProject(admin, 'In dubbio', 'dubbio');
    const doubtMark = collected.length;
    await study(admin, doubtfulProjectId, 'dubbio', async () => {
      await admin.client.importRepository(doubtfulProjectId, { commandId: newCommandId(), url: 'https://example.test/i14/inesistente.git' });
      expect((await admin.client.getProject(doubtfulProjectId)).repositoryImport).toMatchObject({ isPrivate: false });
      await expect.poll(async () => (await admin.client.getProject(doubtfulProjectId)).repositoryImport?.status, { timeout: 90_000 })
        .toMatch(/^(failed|awaiting_reference|redirect_required)$/);
    });
    await companion();
    await expect.poll(() => pseudonyms(doubtMark).filter((id) => ![publicPseudonym, localPseudonym].includes(id)).length, { timeout: 60_000 }).toBe(1);

    // Removing the source does not bring the slug back; the pseudonym is stable for the same target.
    const attachmentId = (await admin.client.getProject(publicStudy.projectId)).attachments![0]!.attachmentId;
    await admin.client.archiveAttachment(publicStudy.projectId, { commandId: newCommandId(), attachmentId });
    const archivedAt = collected.length;
    await another(admin, publicStudy, 'pubblico');
    await companion();
    await expect.poll(() => pseudonyms(archivedAt), { timeout: 60_000 }).toContain(publicPseudonym);

    for (const absent of ['pubblico-t1', 'locale-t1', 'dubbio-t1']) expect(slugs(switchedAt)).not.toContain(absent);
    // Slugs already sent are not exported again: every batch that carried one precedes the switch.
    expect(qualityBatches().filter((batch) => JSON.stringify(batch.records).includes('pubblico-t1')).every((batch) => batch.index < switchedAt)).toBe(true);
    // The local correspondence never leaves.
    for (const absent of [ATTACHMENT_TEXT, LOCAL_FILE_TEXT, 'local:appunti', 'local:inesistente']) expect(sent()).not.toContain(absent);
    expectInstanceAggregates();
  }, 900_000);
});
