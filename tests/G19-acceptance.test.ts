// G19: le prove restano fissate alla copia e alla revisione mostrate, sia quando l'aggiornamento del repository precede o segue la
// valutazione, sia quando la valutazione sospesa conclude il suo commit prima di quello dell'aggiornamento (ordine dei lock).
// `getExercise()` e il fatto storico `exercise_evaluation_completed` espongono `evidence.snapshotId`.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ExerciseView, ProjectEvent, ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

const ORIGINAL_MARKER = 'formulaOriginaria_71c2';
const UPDATED_MARKER = 'formulaNuova_9ab4';
const ORIGINAL_LINE = `  return ms * 2; // ${ORIGINAL_MARKER}`;
const FIRST_ANSWER = `Nella copia ${ORIGINAL_MARKER}, applyLag(2) restituisce 4 perché moltiplica per 2 (prima prova).`;
const IN_FLIGHT_ANSWER = `Nella copia ${ORIGINAL_MARKER}, applyLag(2) restituisce 4 perché moltiplica per 2 (valutazione in corso).`;
const AFTER_UPDATE_ANSWER = `Nella copia ${ORIGINAL_MARKER}, applyLag(2) restituisce 4 perché moltiplica per 2 (risposta dopo l'aggiornamento).`;
// Scadenza della durata di un lavoro del worker per le attese lato server (come in G17/G18).
const JOB_WAIT = { timeout: 60_000 };
// Item preparati in lotto (generatore, risolutore, decisione per ciascuno): la scadenza di G17 per le preparazioni.
const PREPARATION_WAIT = { timeout: 90_000 };

type ProviderInput = {
  model: string;
  tools?: { function: { name: string } }[];
  messages: { role: string; content: string | { text?: string }[] }[];
};
type DraftRequest = {
  itemId?: string;
  targetRevision?: string;
  level?: 1 | 2 | 3;
  difficultyBand?: string;
  draft?: object;
};
type ReviewGate = {
  entered: Promise<void>;
  notifyEntered(): void;
  released: Promise<void>;
  release(): void;
};
type TargetProjection = {
  targetId: string;
  scope: { targetRevision: string };
  needsVerification: boolean;
  progress: string;
};

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
let root = '';
let source = '';
let currentTargetRevision = '1';
let nextReviewGate: ReviewGate | undefined;
let database: DatabaseConnection;
let originalCommit = '';
const reviewerRequests: string[] = [];
const previousRepositoryRoot = process.env.MENTAT_REPOSITORY_ROOT;
const performanceId = crypto.randomUUID();

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function createReviewGate(): ReviewGate {
  let notifyEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { notifyEntered = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { entered, notifyEntered, released, release };
}

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: source, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
}

function commitFile(content: string, message: string): string {
  writeFileSync(join(source, 'src', 'replica.ts'), content);
  git('add', '-f', '.');
  git('commit', '-m', message);
  return git('rev-parse', 'HEAD');
}

function targetRevision(snapshot: ProjectSnapshot): string {
  const revision = snapshot.roadmap?.proposal?.targets.find((target) => target.id === 'replica-1')?.revision;
  if (!revision) throw new Error('Missing replica target revision.');
  return revision;
}

function learningTarget(snapshot: ProjectSnapshot): TargetProjection | undefined {
  const learning = snapshot.learning as unknown as {
    projections?: { targets?: TargetProjection[] };
  } | undefined;
  return learning?.projections?.targets?.find((target) => target.targetId === 'replica-1');
}

function evidenceSnapshotId(view: { evidence: { snapshotId?: string } }): string | undefined {
  return view.evidence.snapshotId;
}

function userInput(input: ProviderInput): DraftRequest {
  const content = input.messages.findLast((message) => message.role === 'user')?.content ?? '';
  const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
  const payload = text.replace(/^<dati_non_attendibili>/, '').replace(/<\/dati_non_attendibili>$/, '').trim();
  return payload.startsWith('{') ? JSON.parse(payload) as DraftRequest : {};
}

function exerciseDraft(request: DraftRequest): object {
  return {
    itemId: request.itemId ?? crypto.randomUUID(),
    knowledgeTarget: 'replica-1',
    targetRevision: request.targetRevision ?? currentTargetRevision,
    memoryMeasurement: 'recall',
    difficultyBand: request.difficultyBand ?? 'intermediate',
    level: request.level ?? 2,
    type: 'open_short',
    prompt: `Nella copia ${ORIGINAL_MARKER}, quanto restituisce applyLag(2)?`,
    codeRefs: [{ path: 'src/replica.ts', startLine: 2, endLine: 2 }],
    referenceAnswer: `Nella copia ${ORIGINAL_MARKER}, applyLag(2) restituisce 4 perché la funzione moltiplica per 2.`,
    evaluation: {
      // Il contratto degli item aperti chiede da 2 a 4 criteri.
      criteria: [
        { id: 'c1', text: 'Indica il risultato 4 della copia mostrata', measurement: 'recall' },
        { id: 'c2', text: 'Spiega che la funzione della copia mostrata moltiplica per 2', measurement: 'recall' },
      ],
    },
    estimatedDurationSeconds: 90,
    version: 1,
    status: 'draft',
  };
}

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', async () => {
    const input = JSON.parse(body) as ProviderInput;
    const offered = (input.tools ?? []).map((tool) => tool.function.name);
    const data = userInput(input);
    let call: { name: string; args: object } | undefined;

    if (input.model === 'g19-roadmap-model' && offered.includes('propose_roadmap')) {
      call = {
        name: 'propose_roadmap',
        args: {
          version: '1',
          concepts: [{
            id: 'replica',
            title: 'Applicare il ritardo della replica',
            estimatedMinutes: 30,
            prerequisiteIds: [],
            codeRefs: [{ path: 'src/replica.ts', startLine: 1, endLine: 3 }],
          }],
          targets: [{
            id: 'replica-1',
            conceptId: 'replica',
            revision: '1',
            statement: 'Calcolare il ritardo della replica',
            requiredLevel: 2,
          }],
          performances: [{
            id: performanceId,
            description: 'Calcolare applyLag nel repository Replica',
            conceptIds: ['replica'],
          }],
        },
      };
    } else if (input.model === 'g19-roadmap-model' && offered.includes('refresh_repository_references')) {
      call = {
        name: 'refresh_repository_references',
        args: {
          references: [{
            conceptId: 'replica',
            codeRefs: [{ path: 'src/replica.ts', startLine: 1, endLine: 3 }],
          }],
          operations: [],
        },
      };
    } else if (input.model === 'g19-exercise-model' && offered.includes('submit_exercise_draft')) {
      call = { name: 'submit_exercise_draft', args: { item: exerciseDraft(data) } };
    } else if (input.model === 'g19-solver-model' && offered.includes('submit_solver_feedback')) {
      call = {
        name: 'submit_solver_feedback',
        args: {
          answer: `Nella copia ${ORIGINAL_MARKER}, applyLag(2) restituisce 4 perché la funzione moltiplica per 2.`,
          assumptions: [],
          missingInformation: [],
          alternatives: [],
          cannotDetermine: false,
        },
      };
    } else if (input.model === 'g19-exercise-model' && offered.includes('submit_exercise_decision')) {
      call = {
        name: 'submit_exercise_decision',
        args: {
          decision: 'keep',
          rationale: 'Il risolutore concorda.',
          unresolvedSubstantialIssue: false,
          item: data.draft ?? {},
        },
      };
    } else if (input.model === 'g19-reviewer-model' && offered.includes('submit_verdict')) {
      reviewerRequests.push(body);
      const gate = nextReviewGate;
      if (gate) {
        nextReviewGate = undefined;
        gate.notifyEntered();
        await gate.released;
      }
      const matchesShownCopy = body.includes(ORIGINAL_MARKER)
        && !body.includes(UPDATED_MARKER)
        && body.includes('restituisce 4');
      call = {
        name: 'submit_verdict',
        args: {
          criteria: [
            { id: 'c1', met: matchesShownCopy, quote: matchesShownCopy ? 'restituisce 4' : null },
            { id: 'c2', met: matchesShownCopy, quote: matchesShownCopy ? 'moltiplica per 2' : null },
          ],
          misconceptions: [],
          flags: [],
        },
      };
    }

    if (!call) {
      response.writeHead(400, { 'content-type': 'text/plain' });
      response.end(`Unexpected provider request: ${input.model} (${offered.join(', ')})`);
      return;
    }

    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({
      id: 'g19-controlled',
      object: 'chat.completion.chunk',
      created: 1,
      model: input.model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({
      tool_calls: [{
        index: 0,
        id: 'call-1',
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      }],
    }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

async function approvedProject(): Promise<string> {
  const project = await client.createProject({
    commandId: newCommandId(),
    topic: 'Replica',
    goal: {
      expectedKnowledge: 'Capire il ritardo della replica',
      expectedCapabilities: 'Calcolare applyLag nel repository Replica',
    },
  });
  const projectId = project.projectId;
  await expect.poll(async () => (await client.getProject(projectId)).status, JOB_WAIT).toBe('ready');

  await client.confirmPerformances(projectId, {
    commandId: newCommandId(),
    expectedVersion: 0,
    performances: [{ id: performanceId, statement: 'Calcolare applyLag nel repository Replica' }],
  });
  await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo' });
  await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, JOB_WAIT).toBe('completed');

  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, JOB_WAIT).toBe('proposed');
  const proposed = await client.getProject(projectId);
  await client.approveRoadmap(projectId, {
    commandId: newCommandId(),
    expectedVersion: proposed.roadmap!.version,
  });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, JOB_WAIT).toBe('approved');
  return projectId;
}

async function prepareItems(projectId: string, count: number): Promise<void> {
  const workIds: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const receipt = await client.prepareExercise(projectId, {
      commandId: newCommandId(),
      targetId: 'replica-1',
      level: 2,
    });
    if (!receipt.workId) throw new Error('The preparation was not accepted as work.');
    workIds.push(receipt.workId);
  }
  // Stato e motivo di ogni preparazione: un rosso mostra perché un item non è stato ammesso.
  await expect.poll(async () => {
    const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
    return workIds.map((workId) => {
      const entry = preparations.find((candidate) => candidate.workId === workId);
      return `${entry?.status}:${entry?.failure}`;
    });
  }, PREPARATION_WAIT).toEqual(workIds.map(() => 'admitted:null'));
}

/** A study exercise on the open L2 items: the L1 pass is seeded, so the level the code chooses is 2. */
async function administer(projectId: string): Promise<string> {
  await seedStudyPass(environment.databaseUrl, { projectId, targetId: 'replica-1' });
  return administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 'replica-1' });
}

async function answerExercise(projectId: string, exerciseId: string, text: string): Promise<void> {
  await client.submitExerciseAnswer(projectId, {
    commandId: newCommandId(),
    exerciseId,
    answer: { kind: 'answer', response: { type: 'open_short', text } },
  });
  await client.closeExerciseDifficulty(projectId, {
    commandId: newCommandId(),
    exerciseId,
    choice: 'easy',
  });
}

async function evaluatedExercise(projectId: string, exerciseId: string): Promise<Extract<ExerciseView, { phase: 'evaluated' }>> {
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, JOB_WAIT).toBe('evaluated');
  const exercise = await client.getExercise(projectId, exerciseId);
  if (exercise.phase !== 'evaluated') throw new Error('Exercise evaluation did not complete.');
  return exercise;
}

async function allProjectEvents(projectId: string): Promise<ProjectEvent[]> {
  const events: ProjectEvent[] = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(projectId, before, 100);
    events.push(...page.events);
    if (page.nextBefore === null) return events;
    before = page.nextBefore;
  }
}

describe('G19 acceptance: le prove restano fissate alla copia e alla revisione mostrate', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-g19-'));
    source = join(root, 'learner', 'repo');
    mkdirSync(join(source, 'src'), { recursive: true });
    git('init', '-b', 'main');
    git('config', 'user.email', 'fixture@example.test');
    git('config', 'user.name', 'Fixture');
    writeFileSync(join(source, 'src', 'replica.ts'), `export function applyLag(ms: number) {\n${ORIGINAL_LINE}\n}\n`);
    git('add', '-f', '.');
    git('commit', '-m', 'original repository');
    originalCommit = git('rev-parse', 'HEAD');
    process.env.MENTAT_REPOSITORY_ROOT = root;

    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Missing controlled provider.');

    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({
      code: await createBootstrapCode(environment),
      email: 'g19@example.test',
      username: 'learner',
      password: 'a-long-g19-password',
      birthYear: 1990,
    });

    await environment.runCli(
      ['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'],
      `http://127.0.0.1:${address.port}/v1\n`,
    );
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as {
      credentialId: string;
      kind: string;
    }[];
    const endpoint = credentials.find((entry) => entry.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing provider endpoint credential.');

    for (const [role, model] of [
      ['roadmap_generator', 'g19-roadmap-model'],
      ['exercise_generator', 'g19-exercise-model'],
      ['solver', 'g19-solver-model'],
      ['reviewer', 'g19-reviewer-model'],
    ] as const) {
      await client.configureModel({
        role,
        provider: 'openai-compatible',
        api: 'openai-completions',
        accessMode: 'local',
        model,
        endpointCredentialId: endpoint.credentialId,
        apiKeyCredentialId: null,
        parameters: {},
      });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
  }, 120_000);

  // Ogni test parte dalla copia originaria, con la revisione iniziale e senza richieste di revisione del test precedente.
  beforeEach(() => {
    git('reset', '-q', '--hard', originalCommit);
    currentTargetRevision = '1';
    reviewerRequests.length = 0;
    nextReviewGate = undefined;
  });

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (provider.listening) {
      const closed = once(provider, 'close');
      provider.closeAllConnections();
      provider.close();
      await closed;
    }
    if (previousRepositoryRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT;
    else process.env.MENTAT_REPOSITORY_ROOT = previousRepositoryRoot;
    if (root) rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it('conserva item, estratti, revisione ed evidenze quando l’aggiornamento precede o segue la valutazione', async () => {
    const projectId = await approvedProject();
    const initial = await client.getProject(projectId);
    const initialSource = initial.repositorySource?.snapshot;
    if (!initialSource) throw new Error('Missing original repository snapshot.');
    const originalRevision = targetRevision(initial);

    await prepareItems(projectId, 3);
    const exerciseIds = [
      await administer(projectId),
      await administer(projectId),
      await administer(projectId),
    ];
    expect(new Set(exerciseIds).size).toBe(3);

    const [beforeUpdateId, inFlightId, afterUpdateId] = exerciseIds;
    if (!beforeUpdateId || !inFlightId || !afterUpdateId) throw new Error('Missing administered exercise.');
    const originalViews = await Promise.all(exerciseIds.map((exerciseId) => client.getExercise(projectId, exerciseId)));
    for (const view of originalViews) {
      expect(view.targetRevision).toBe(originalRevision);
      expect(view.item?.snapshotId).toBe(initialSource.snapshotId);
      expect(view.item?.prompt).toContain(ORIGINAL_MARKER);
      expect(view.item?.codeExcerpts).toEqual([{
        path: 'src/replica.ts',
        startLine: 2,
        endLine: 2,
        content: ORIGINAL_LINE,
      }]);
    }

    // Questa valutazione precede l'aggiornamento e fornisce supporto storico sulla revisione originaria.
    await answerExercise(projectId, beforeUpdateId, FIRST_ANSWER);
    const firstEvaluation = await evaluatedExercise(projectId, beforeUpdateId);
    expect(firstEvaluation.evidence.outcome).toBe('pass');
    expect(firstEvaluation.targetRevision).toBe(originalRevision);
    expect(evidenceSnapshotId(firstEvaluation)).toBe(initialSource.snapshotId);
    expect(learningTarget(await client.getProject(projectId))).toMatchObject({
      scope: { targetRevision: originalRevision },
      needsVerification: false,
    });

    // La seconda valutazione resta sospesa mentre la nuova copia viene installata.
    const gate = createReviewGate();
    nextReviewGate = gate;
    await answerExercise(projectId, inFlightId, IN_FLIGHT_ANSWER);
    await gate.entered;
    await expect.poll(async () => (await client.getExercise(projectId, inFlightId)).phase).toBe('evaluating');

    const nextCommit = commitFile(
      `export function applyLag(ms: number) {\n  return ms * 3; // ${UPDATED_MARKER}\n}\n`,
      'updated repository',
    );
    try {
      await client.updateRepository(projectId, { commandId: newCommandId() });
      await expect.poll(async () => {
        const snapshot = await client.getProject(projectId);
        return snapshot.repositorySource?.snapshot.commit === nextCommit
          && targetRevision(snapshot) !== originalRevision;
      }, JOB_WAIT).toBe(true);

      const updated = await client.getProject(projectId);
      const currentRevision = targetRevision(updated);
      currentTargetRevision = currentRevision;
      expect(updated.repositorySource?.snapshot.snapshotId).not.toBe(initialSource.snapshotId);
      expect(learningTarget(updated)).toMatchObject({
        scope: { targetRevision: currentRevision },
        needsVerification: true,
      });

      const stillEvaluating = await client.getExercise(projectId, inFlightId);
      expect(stillEvaluating.phase).toBe('evaluating');
      expect(stillEvaluating.targetRevision).toBe(originalRevision);
      expect(stillEvaluating.item).toEqual(originalViews[1]?.item);

      const stillAwaitingAnswer = await client.getExercise(projectId, afterUpdateId);
      expect(stillAwaitingAnswer.phase).toBe('awaiting_answer');
      expect(stillAwaitingAnswer.targetRevision).toBe(originalRevision);
      expect(stillAwaitingAnswer.item).toEqual(originalViews[2]?.item);
    } finally {
      gate.release();
    }

    const inFlightEvaluation = await evaluatedExercise(projectId, inFlightId);
    expect(inFlightEvaluation).toMatchObject({
      targetRevision: originalRevision,
      item: originalViews[1]?.item,
      answer: { response: { text: IN_FLIGHT_ANSWER } },
      evidence: { outcome: 'pass' },
    });
    expect(evidenceSnapshotId(inFlightEvaluation)).toBe(initialSource.snapshotId);

    // La risposta arriva dopo l'aggiornamento, ma viene corretta sull'item e sugli estratti già mostrati.
    await answerExercise(projectId, afterUpdateId, AFTER_UPDATE_ANSWER);
    const afterUpdateEvaluation = await evaluatedExercise(projectId, afterUpdateId);
    expect(afterUpdateEvaluation).toMatchObject({
      targetRevision: originalRevision,
      item: originalViews[2]?.item,
      answer: { response: { text: AFTER_UPDATE_ANSWER } },
      evidence: { outcome: 'pass' },
    });
    expect(evidenceSnapshotId(afterUpdateEvaluation)).toBe(initialSource.snapshotId);

    const final = await client.getProject(projectId);
    const currentRevision = targetRevision(final);
    expect(currentRevision).not.toBe(originalRevision);
    expect(learningTarget(final)).toMatchObject({
      scope: { targetRevision: currentRevision },
      needsVerification: true,
    });

    const completed = (await allProjectEvents(projectId)).filter((event) => event.type === 'exercise_evaluation_completed');
    expect(completed).toHaveLength(3);
    for (const [exerciseId, answer] of [
      [beforeUpdateId, FIRST_ANSWER],
      [inFlightId, IN_FLIGHT_ANSWER],
      [afterUpdateId, AFTER_UPDATE_ANSWER],
    ] as const) {
      const fact = completed.find((event) => event.refs.exerciseId === exerciseId);
      expect(fact?.data).toMatchObject({
        targetRevision: originalRevision,
        item: {
          prompt: expect.stringContaining(ORIGINAL_MARKER),
          snapshotId: initialSource.snapshotId,
          codeExcerpts: [expect.objectContaining({
            content: expect.stringContaining(ORIGINAL_MARKER),
          })],
        },
        answer: { response: { text: answer } },
        evidence: { outcome: 'pass', snapshotId: initialSource.snapshotId },
      });
    }

    for (const answer of [IN_FLIGHT_ANSWER, AFTER_UPDATE_ANSWER]) {
      const request = reviewerRequests.find((body) => body.includes(answer));
      expect(request).toContain(ORIGINAL_MARKER);
      expect(request).not.toContain(UPDATED_MARKER);
    }
  }, 300_000);

  it('una valutazione sospesa che si conclude prima dell’aggiornamento conta sulla revisione originaria e il target chiede riconferma', async () => {
    const projectId = await approvedProject();
    const initial = await client.getProject(projectId);
    const initialSource = initial.repositorySource?.snapshot;
    if (!initialSource) throw new Error('Missing original repository snapshot.');
    const originalRevision = targetRevision(initial);
    await prepareItems(projectId, 1);
    const exerciseId = await administer(projectId);
    const shown = await client.getExercise(projectId, exerciseId);

    const gate = createReviewGate();
    nextReviewGate = gate;
    await answerExercise(projectId, exerciseId, IN_FLIGHT_ANSWER);
    await gate.entered;
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('evaluating');

    // Il lock del progetto ordina i due commit: la valutazione si mette in coda per prima, l'aggiornamento dopo.
    // Si contano solo le attese sul lock di questo database con cui il commit di valutazione e l'aggiornamento (comando e worker)
    // aprono la transazione, non quelle del pianificatore del pool o delle preparazioni. LEARNQA: il commit di valutazione prende il
    // lock `FOR NO KEY UPDATE` (`lockForCommit`), l'aggiornamento `FOR UPDATE`: i due si escludono, quindi l'ordine resta quello d'arrivo.
    const waiting = async () => (await database.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
         AND query IN ('SELECT 1 FROM projects WHERE id = $1 AND account_id = $2 FOR NO KEY UPDATE', 'SELECT 1 FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE')`,
    )).rows[0]!.n;
    const holder = await database.pool.connect();
    let updating: Promise<unknown> | undefined;
    let nextCommit = '';
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
      gate.release();
      await expect.poll(waiting, JOB_WAIT).toBe(1);
      nextCommit = commitFile(
        `export function applyLag(ms: number) {\n  return ms * 3; // ${UPDATED_MARKER}\n}\n`,
        'updated repository',
      );
      updating = client.updateRepository(projectId, { commandId: newCommandId() });
      await expect.poll(waiting, JOB_WAIT).toBe(2);
    } finally {
      gate.release();
      await holder.query('COMMIT');
      holder.release();
    }
    await updating;

    const evaluated = await evaluatedExercise(projectId, exerciseId);
    expect(evaluated).toMatchObject({
      targetRevision: originalRevision,
      item: shown.item,
      answer: { response: { text: IN_FLIGHT_ANSWER } },
      evidence: { outcome: 'pass', snapshotId: initialSource.snapshotId },
    });

    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return snapshot.repositorySource?.snapshot.commit === nextCommit && targetRevision(snapshot) !== originalRevision;
    }, JOB_WAIT).toBe(true);
    const updated = await client.getProject(projectId);
    const currentRevision = targetRevision(updated);
    currentTargetRevision = currentRevision;
    // Il supporto della revisione originaria resta storico: il target appreso va riconfermato sulla revisione nuova.
    expect(learningTarget(updated)).toMatchObject({
      scope: { targetRevision: currentRevision },
      progress: 'learned',
      needsVerification: true,
    });

    const events = await allProjectEvents(projectId);
    const completed = events.find((event) => event.type === 'exercise_evaluation_completed' && event.refs.exerciseId === exerciseId);
    const renewed = events.find((event) => event.type === 'repository_update_completed');
    expect(completed && renewed && completed.seq < renewed.seq).toBe(true);
    expect(completed?.data).toMatchObject({
      targetRevision: originalRevision,
      item: { snapshotId: initialSource.snapshotId },
      evidence: { outcome: 'pass', snapshotId: initialSource.snapshotId },
    });
    expect(reviewerRequests.find((body) => body.includes(IN_FLIGHT_ANSWER))).not.toContain(UPDATED_MARKER);
  }, 300_000);
});
