import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import type { ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const openItem = {
  itemId: 'replication-lag/L2/010',
  knowledgeTarget: 'replication-lag',
  targetRevision: 1,
  memoryMeasurement: 'none',
  difficultyBand: 'intermediate',
  level: 2,
  type: 'open_short',
  prompt: 'Perché una lettura subito dopo una scrittura può restituire il dato vecchio?',
  estimatedDurationSeconds: 90,
  referenceAnswer: 'La replica letta non ha ancora ricevuto la modifica dal primary.',
  evaluation: { criteria: [{ id: 'c1', text: 'Nomina il dato vecchio' }, { id: 'c2', text: 'Nomina il ritardo della replica' }] },
  version: 1,
  status: 'validated',
};
const coherentChoice = {
  itemId: 'replica-roles/L1/099', knowledgeTarget: 'replica-roles', targetRevision: 1, memoryMeasurement: 'none',
  difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: 'Dove si scrive?',
  options: [{ id: 'o1', text: 'Sul primary', correct: true }, { id: 'o2', text: 'Su una replica', correct: false }],
  estimatedDurationSeconds: 20, version: 1, status: 'validated',
};
/** A closed item without any correct option: the scorer cannot grade it. */
const incoherentChoice = {
  itemId: 'replica-roles/L1/099', knowledgeTarget: 'replica-roles', targetRevision: 1, memoryMeasurement: 'none',
  difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: 'Dove si scrive?',
  options: [{ id: 'o1', text: 'Sul primary', correct: false }, { id: 'o2', text: 'Su una replica', correct: false }],
  estimatedDurationSeconds: 20, version: 1, status: 'validated',
};
const learnerText = 'Si legge il dato vecchio dalla replica in ritardo.';
const openAnswer = { kind: 'answer', response: { type: 'open_short', text: learnerText } } as const;

type Step = 'verdict' | 'server_error' | 'invalid_quote' | 'wrong_tool' | 'silent' | { readonly busy: string };

let environment: TestEnvironment;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
let script: Step[] = [];
let requests = 0;
/** The bodies of every Reviewer request, so a test can count the calls that carry its own answer. */
const bodies: string[] = [];
let limitsDirectory = '';
const server = createServer((request, response) => { void handle(request, response); });

function stream(response: ServerResponse, name: string, args: unknown): void {
  const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'e10', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }));
  response.write(chunk({}, 'tool_calls'));
  response.end('data: [DONE]\n\n');
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  let body = '';
  request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
  await once(request, 'end');
  requests += 1;
  bodies.push(body);
  const step = script.shift() ?? 'verdict';
  if (typeof step === 'object') {
    response.writeHead(429, { 'content-type': 'application/json', 'retry-after': step.busy });
    response.end(JSON.stringify({ error: { message: 'Rate limit reached' } }));
  } else if (step === 'server_error') {
    response.writeHead(500, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'provider failed' } }));
  } else if (step === 'silent') {
    // Headers arrive, then nothing: the configured silence ceiling must end the call.
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.flushHeaders();
  } else {
    const quote = step === 'invalid_quote' ? 'parole mai scritte dal learner' : 'dato vecchio';
    stream(response, step === 'wrong_tool' ? 'explain' : 'submit_verdict', { criteria: [{ id: 'c1', met: true, quote }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] });
  }
}

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

async function readyProject(topic: string): Promise<string> {
  const receipt = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Repliche', expectedCapabilities: 'Spiegare il ritardo' } });
  await eventually(() => client.getProject(receipt.projectId), (project) => project.status === 'ready', 'Project not ready.');
  return receipt.projectId;
}

async function seed(projectId: string, item: unknown): Promise<string> {
  const exerciseId = randomUUID();
  await database.pool.query(
    `INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, shown_at, target_statement)
     SELECT $1, account_id, id, $2::jsonb, 'replication-lag', '1', now(), 'Spiegare il replication lag' FROM projects WHERE id = $3`,
    [exerciseId, JSON.stringify(item), projectId],
  );
  return exerciseId;
}

async function answered(projectId: string, item: unknown, answer: unknown = openAnswer, beforeEvaluation?: (exerciseId: string) => Promise<void>) {
  const exerciseId = await seed(projectId, item);
  const receipt = await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: answer as typeof openAnswer }) as { workId: string; evaluationRunId: string };
  await beforeEvaluation?.(exerciseId);
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  return { exerciseId, ...receipt };
}

async function completedEvaluations(projectId: string): Promise<number> {
  const page = await client.getProjectEventHistory(projectId, undefined, 100);
  return page.events.filter((event) => event.type === 'exercise_evaluation_completed').length;
}

function owned(snapshot: ProjectSnapshot) {
  return JSON.stringify({ learning: snapshot.learning ?? null, memory: snapshot.memory ?? null, availability: snapshot.focus.availability });
}

describe('E10: a technical failure is never a grade, and the original answer can be retried', () => {
  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    limitsDirectory = mkdtempSync(join(tmpdir(), 'mentat-e10-limits-'));
    const limitsFile = join(limitsDirectory, 'limits.json');
    const limits = JSON.parse(readFileSync(new URL('../config/limits.json', import.meta.url), 'utf8')) as Record<string, unknown>;
    // Production waits 60 s of silence; the same configured ceiling is shortened at the system boundary.
    writeFileSync(limitsFile, JSON.stringify({ ...limits, modelSilenceMs: 1500 }));
    const previous = process.env.MENTAT_LIMITS_FILE;
    process.env.MENTAT_LIMITS_FILE = limitsFile;
    try {
      environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    } finally {
      if (previous === undefined) delete process.env.MENTAT_LIMITS_FILE;
      else process.env.MENTAT_LIMITS_FILE = previous;
    }
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      if (cookie) headers.set('cookie', cookie);
      const response = await fetch(input, { ...init, headers });
      cookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? cookie;
      return response;
    } });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e10-failures@example.test', password: 'an-e10-failure-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find(({ kind }) => kind === 'provider_endpoint')!;
    await client.configureModel({ role: 'reviewer', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (limitsDirectory) rmSync(limitsDirectory, { recursive: true, force: true });
  }, 60_000);

  it.each([
    ['an invalid schema', ['wrong_tool', 'wrong_tool'], 2],
    ['a quotation absent from the answer', ['invalid_quote', 'invalid_quote'], 2],
    ['a provider error after the automatic repetition', ['server_error', 'server_error'], 2],
    ['a silence timeout on both attempts', ['silent', 'silent'], 2],
  ] as const)('turns %s into an error without evidence or learner changes', async (_name, steps, calls) => {
    const projectId = await readyProject(`Failure ${_name}`);
    const before = owned(await client.getProject(projectId));
    script = [...steps];
    const sent = requests;
    const { exerciseId } = await answered(projectId, openItem);
    const failed = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'error', 'No error phase.');
    expect(failed).toMatchObject({ phase: 'error', failure: { message: 'Valutazione non disponibile: non è un tuo errore', retryLabel: 'Riprova valutazione' }, answer: openAnswer });
    expect(failed).not.toHaveProperty('evidence');
    expect(JSON.stringify(failed)).not.toMatch(/Errata/);
    expect(requests - sent).toBe(calls);
    expect(await completedEvaluations(projectId)).toBe(0);
    expect(owned(await client.getProject(projectId))).toBe(before);
    script = [];
  }, 120_000);

  it('allows any number of explicit retries, each a new run on the same answer, until one succeeds with one evidence', async () => {
    const projectId = await readyProject('Unlimited retries');
    script = ['server_error', 'server_error'];
    const first = await answered(projectId, openItem);
    await eventually(() => client.getExercise(projectId, first.exerciseId), (view) => view.phase === 'error', 'No first error.');
    const runs = new Set([first.evaluationRunId]);
    for (let retry = 0; retry < 3; retry += 1) {
      script = ['server_error', 'server_error'];
      const receipt = await client.retryExerciseEvaluation(projectId, { commandId: newCommandId(), exerciseId: first.exerciseId }) as { status: string; workId: string; evaluationRunId: string };
      expect(receipt).toMatchObject({ status: 'accepted', workId: first.workId });
      runs.add(receipt.evaluationRunId);
      await eventually(() => client.getExercise(projectId, first.exerciseId), (view) => view.phase === 'error' && view.evaluationRunId === receipt.evaluationRunId, 'Retry did not fail.');
    }
    script = [];
    const last = await client.retryExerciseEvaluation(projectId, { commandId: newCommandId(), exerciseId: first.exerciseId }) as { evaluationRunId: string };
    runs.add(last.evaluationRunId);
    expect(runs.size).toBe(5);
    const evaluated = await eventually(() => client.getExercise(projectId, first.exerciseId), (view) => view.phase === 'evaluated', 'Last retry did not evaluate.');
    expect(evaluated).toMatchObject({ answer: openAnswer, difficulty: { status: 'recorded', value: 'easy' }, evaluationRunId: last.evaluationRunId });
    expect(await completedEvaluations(projectId)).toBe(1);
  }, 180_000);

  it('runs one retry cycle at a time on the original answer, without reopening difficulty, and never re-grades an evaluated answer', async () => {
    const projectId = await readyProject('One retry cycle');
    const sentinel = 'sentinella-ciclo-unico';
    const answer = { kind: 'answer', response: { type: 'open_short', text: `Si legge il dato vecchio dalla replica in ritardo, ${sentinel}.` } } as const;
    const judged = () => bodies.filter((body) => body.includes(sentinel)).length;
    script = ['server_error', 'server_error'];
    const { exerciseId } = await answered(projectId, openItem, answer);
    const failed = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'error', 'No technical failure.');
    expect(failed).toMatchObject({ failure: { reason: 'limit_reached' }, answer });
    script = [];
    const sentBefore = judged();

    // Two different retry commands: the second joins the cycle of the first, or finds its evidence if that cycle already ended.
    const first = await client.retryExerciseEvaluation(projectId, { commandId: newCommandId(), exerciseId });
    const second = await client.retryExerciseEvaluation(projectId, { commandId: newCommandId(), exerciseId });
    expect(first.status).toBe('accepted');
    if (second.status === 'accepted') expect(second.refs).toEqual(first.refs);
    else expect(second).toMatchObject({ status: 'completed', refs: { exerciseId } });
    const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Retry did not complete.');
    // The original answer was judged once, and the difficulty chosen before the failure is kept, not asked again.
    expect(judged() - sentBefore).toBe(1);
    expect(evaluated).toMatchObject({ answer, difficulty: { status: 'recorded', value: 'easy' }, evidence: { outcome: 'partial' } });

    // A retry after the answer was evaluated completes at once on the stored evidence: no new cycle, no call.
    expect(await client.retryExerciseEvaluation(projectId, { commandId: newCommandId(), exerciseId })).toMatchObject({ status: 'completed', refs: { exerciseId } });
    expect(judged() - sentBefore).toBe(1);
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    expect(history.events.filter((event) => event.type === 'exercise_evaluation_completed' && event.data.exerciseId === exerciseId)).toHaveLength(1);
  }, 180_000);

  it('waits out certain rejections without spending the fault budget and shows the busy wait on the evaluation', async () => {
    const projectId = await readyProject('Busy reviewer');
    script = [{ busy: '2' }, 'server_error', 'verdict'];
    const sent = requests;
    const after = (await client.getProject(projectId)).asOfSeq;
    const { exerciseId, workId } = await answered(projectId, openItem);
    const events = await fetch(`${environment.baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`, { headers: { cookie }, signal: AbortSignal.timeout(30_000) });
    const reader = events.body!.getReader();
    let transcript = '';
    try {
      while (!transcript.includes('"kind":"provider_busy"')) {
        const part = await reader.read();
        if (part.done) throw new Error('Stream closed before the busy wait.');
        transcript += new TextDecoder().decode(part.value);
      }
    } finally { await reader.cancel(); }
    const busy = transcript.split('\n').find((line) => line.includes('"kind":"provider_busy"'))!;
    expect(JSON.parse(busy.slice('data: '.length))).toMatchObject({ kind: 'provider_busy', workId });
    const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Busy wait did not end in evaluation.');
    expect(evaluated).toMatchObject({ evidence: { outcome: 'partial' } });
    expect(requests - sent).toBe(3);
  }, 120_000);

  it('ends the wait at once when Retry-After cannot fit in the remaining sixty seconds', async () => {
    const projectId = await readyProject('Incompatible Retry-After');
    script = [{ busy: '120' }];
    const sent = requests;
    const started = Date.now();
    const { exerciseId } = await answered(projectId, openItem);
    const failed = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'error', 'No error after an incompatible Retry-After.');
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(failed).toMatchObject({ failure: { reason: 'provider_busy' } });
    expect(requests - sent).toBe(1);
    expect(await completedEvaluations(projectId)).toBe(0);
  }, 120_000);

  it('runs a broken closed scorer once per cycle and fails it like the Reviewer, without a grade', async () => {
    const projectId = await readyProject('Broken scorer');
    const before = owned(await client.getProject(projectId));
    const sent = requests;
    // The stored item becomes incoherent after the answer was accepted (the boundary is the database row).
    const { exerciseId } = await answered(projectId, coherentChoice, { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } }, async (id) => {
      // Simulates a corrupted row: the immutability trigger is bypassed only for this fixture session.
      const connection = await database.pool.connect();
      try {
        await connection.query('BEGIN');
        await connection.query('SET LOCAL session_replication_role = replica');
        await connection.query('UPDATE exercise_administrations SET item = $2::jsonb WHERE id = $1', [id, JSON.stringify(incoherentChoice)]);
        await connection.query('COMMIT');
      } finally {
        connection.release();
      }
    });
    const failed = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'error', 'Broken scorer did not fail.');
    expect(failed).toMatchObject({ failure: { reason: 'invalid_item', message: 'Valutazione non disponibile: non è un tuo errore', retryLabel: 'Riprova valutazione' } });
    const retry = await client.retryExerciseEvaluation(projectId, { commandId: newCommandId(), exerciseId }) as { evaluationRunId: string };
    await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'error' && view.evaluationRunId === retry.evaluationRunId, 'Retry of the scorer did not fail.');
    expect(requests).toBe(sent);
    expect(await completedEvaluations(projectId)).toBe(0);
    expect(owned(await client.getProject(projectId))).toBe(before);
  }, 120_000);
});
