import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type Socket } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt } from '../packages/contract/src/index';
import { claimReminder, createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const EMAIL = 'v06-reminders@example.test';
const PASSWORD = 'a-long-v06-reminders-password';
const HOUR = 3_600_000;
const TARGET_IDS = ['t1', 't2'];
const performanceId = crypto.randomUUID();

type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };

let now = new Date('2026-01-02T03:04:05.000Z');
let environment: TestEnvironment | undefined;
let client: MentatClient;
let cookie = '';
let provider: Server | undefined;
let providerUrl = '';
let smtp: SmtpCapture | undefined;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const recallItem = {
  itemId: 'v06-reminder-recall', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2,
  type: 'completion', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?', ordered: true,
  spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 60, version: 1, status: 'draft',
};

function userText(input: ProviderInput): string {
  const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
}

// Answers are chosen by the configured model (one model per role).
const providerServer = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    let name = input.tools[0]!.function.name;
    let output: unknown;
    if (input.model === 'roadmap') {
      output = {
        version: '1',
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: TARGET_IDS.map((id) => ({ id, conceptId: 'joins', revision: '1', statement: `Spiegare ${id}`, requiredLevel: 2 })),
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      };
    } else if (name === 'submit_exercise_decision') {
      const preparation = JSON.parse(userText(input)) as { draft?: object };
      output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
    } else if (input.model === 'generator') {
      const preparation = JSON.parse(userText(input)) as { itemId?: string; targetId?: string; targetRevision?: string };
      name = 'submit_exercise_draft';
      output = { item: { ...recallItem, itemId: preparation.itemId ?? recallItem.itemId, knowledgeTarget: preparation.targetId ?? 't1', targetRevision: preparation.targetRevision ?? '1' } };
    } else if (input.model === 'solver') {
      name = 'submit_solver_feedback';
      output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
    } else {
      response.writeHead(500).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(`data: ${JSON.stringify({
      id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model,
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }],
    })}\n\n`);
    response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

interface SmtpCapture {
  readonly url: string;
  /** Messages the capture acknowledged. */
  readonly messages: string[];
  /** Messages received whose acknowledgement is held while `hold` is on. */
  readonly held: string[];
  hold: boolean;
  /**
   * `silent`: accepts the connection and never answers, as a server that hangs would. `drop`: receives the whole message, then
   * closes the connection without acknowledging it, so the sender cannot know whether it was delivered.
   */
  mode: 'answer' | 'silent' | 'drop';
  /** Connections opened while `silent`, and how many of them the client gave up on. */
  silentConnections: number;
  abandoned: number;
  /** Messages received while `drop`, never acknowledged. */
  readonly dropped: string[];
  release(): void;
  close(): Promise<void>;
}

/** SMTP capture at the system boundary; while `hold` is on it keeps the final acknowledgement of a message, as a slow server would. */
async function createSmtpCapture(): Promise<SmtpCapture> {
  const waiting: { socket: Socket; message: string }[] = [];
  const capture: SmtpCapture = {
    url: '',
    messages: [],
    held: [],
    hold: false,
    mode: 'answer',
    silentConnections: 0,
    abandoned: 0,
    dropped: [],
    release() {
      capture.hold = false;
      for (const { socket, message } of waiting.splice(0)) {
        capture.messages.push(message);
        socket.write('250 message accepted\r\n');
      }
      capture.held.length = 0;
    },
    close: async () => undefined,
  };
  const server = createTcpServer((socket) => {
    let buffer = '';
    let receiving = false;
    if (capture.mode === 'silent') {
      capture.silentConnections += 1;
      socket.on('error', () => undefined);
      socket.on('close', () => { capture.abandoned += 1; });
      return;
    }
    socket.write('220 mentat-test ESMTP\r\n');
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      while (true) {
        if (receiving) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          const message = buffer.slice(0, end).replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/gi, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
          buffer = buffer.slice(end + 5);
          receiving = false;
          if (capture.mode === 'drop') {
            capture.dropped.push(message);
            socket.destroy();
            return;
          }
          if (capture.hold) {
            capture.held.push(message);
            waiting.push({ socket, message });
          } else {
            capture.messages.push(message);
            socket.write('250 message accepted\r\n');
          }
          continue;
        }
        const lineEnd = buffer.indexOf('\r\n');
        if (lineEnd < 0) return;
        const line = buffer.slice(0, lineEnd).toUpperCase();
        buffer = buffer.slice(lineEnd + 2);
        if (line.startsWith('DATA')) { receiving = true; socket.write('354 end with <CR><LF>.<CR><LF>\r\n'); }
        else if (line.startsWith('QUIT')) { socket.write('221 closing connection\r\n'); socket.end(); return; }
        else socket.write('250 mentat-test\r\n');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The SMTP capture did not bind.');
  return Object.assign(capture, {
    url: `smtp://127.0.0.1:${address.port}`,
    close: () => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      capture.release();
      server.close((error) => error ? reject(error) : resolve());
      return promise;
    },
  });
}

describe('V06: study activity across histories, and reminders as background work', () => {
  beforeAll(async () => {
    provider = providerServer;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    providerUrl = `http://127.0.0.1:${address.port}/v1`;
  });

  afterEach(async () => {
    await environment?.close();
    environment = undefined;
    await smtp?.close();
    smtp = undefined;
  }, 60_000);

  afterAll(async () => {
    if (provider?.listening) {
      const closed = once(provider, 'close');
      provider.close();
      await closed;
    }
  });

  async function start(limits: Record<string, unknown>): Promise<void> {
    cookie = '';
    now = new Date('2026-01-02T03:04:05.000Z');
    smtp = await createSmtpCapture();
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => now }, smtp: { url: smtp.url, from: 'no-reply@example.test' }, limits });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: EMAIL, password: PASSWORD, birthYear: 1990 });
    await expect.poll(() => smtp!.messages.length).toBeGreaterThan(0);
    const token = smtp.messages[0]?.match(/[?&]token=([A-Za-z0-9_-]+)/)?.[1];
    if (!token) throw new Error('The verification email did not contain its one-time token.');
    await client.verifyEmail({ token });
    await client.login({ identifier: EMAIL, password: PASSWORD });
    smtp.messages.length = 0;
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
  }

  async function travelTo(instant: Date): Promise<void> {
    now = instant;
    await environment!.restart();
    cookie = '';
    client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: authenticatedFetch });
    await client.login({ identifier: EMAIL, password: PASSWORD });
  }

  async function approvedProject(): Promise<string> {
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Join SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    const preparations: AcceptedReceipt[] = [];
    for (const targetId of TARGET_IDS) preparations.push(await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 }));
    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return preparations.every(({ workId }) => snapshot.exercisePreparations?.find((entry) => entry.workId === workId)?.status === 'admitted');
    }, { timeout: 90_000 }).toBe(true);
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    return projectId;
  }

  /** Saves an answer; returns once it is saved (`settle` also closes the difficulty and waits for the evaluation). */
  async function answer(projectId: string, targetId: string, settle = true): Promise<{ commandId: string; exerciseId: string }> {
    const administered = await client.administerExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
    const exerciseId = administered.refs.exerciseId!;
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
    const commandId = newCommandId();
    await client.submitExerciseAnswer(projectId, { commandId, exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
    if (settle) {
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    }
    return { commandId, exerciseId };
  }

  it('reads the last activity of a history written before the fact existed, and keeps every page of the log readable', async () => {
    await start({});
    const projectId = await approvedProject();
    const first = await answer(projectId, 't1');
    now = new Date(now.getTime() + HOUR);
    await travelTo(now);
    const second = await answer(projectId, 't2');
    const recorded = await client.getStudyActivity();
    expect(recorded.lastStudyActivity).toMatchObject({ kind: 'exercise_answered', projectId, targetIds: ['t2'], occurredAt: now.toISOString() });

    // The whole log, with the new facts among the facts written before them, still validates page by page.
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    const activities = history.events.flatMap((event) => (event.type === 'study_activity_recorded' ? [event] : []));
    expect(activities.map(({ causedBy }) => causedBy).sort()).toEqual([first.commandId, second.commandId].sort());

    // A log written before V06 has the answers but no study fact: the latest saved answer stands for the activity, never a first access.
    const database = createDatabase(environment!.databaseUrl);
    let answerEventId: string;
    try {
      await database.pool.query("DELETE FROM project_events WHERE event_type = 'study_activity_recorded'");
      answerEventId = (await database.pool.query<{ answer_event_id: string }>('SELECT answer_event_id FROM exercise_administrations WHERE id = $1', [second.exerciseId])).rows[0]!.answer_event_id;
    } finally {
      await database.pool.end();
    }
    expect(await client.getStudyActivity()).toEqual({
      lastStudyActivity: { activityId: answerEventId, kind: 'exercise_answered', occurredAt: now.toISOString(), projectId, targetIds: ['t2'] },
      pause: { state: 'no_pause', thresholdHours: 48 },
    });
    await travelTo(new Date(now.getTime() + 48 * HOUR + 1));
    expect((await client.getStudyActivity()).pause.state).toBe('significant_pause');
  }, 600_000);

  it('keeps the interactive slot free while a reminder is being delivered, and honours configured daily and unanswered limits', async () => {
    await start({ workerConcurrency: 2, workerInteractiveReserved: 1, reminders: { maxPerDay: 2, stopAfterUnanswered: 2 } });
    const projectId = await approvedProject();
    await answer(projectId, 't1');
    await answer(projectId, 't2');
    await client.setReminderPreferences({ commandId: newCommandId(), enabled: true, channel: 'email', localTime: '09:00', timeZone: 'UTC' });

    // A month later, past the hour: the reminder job takes the only general slot and its delivery hangs at the SMTP server.
    const day = Date.parse('2026-02-02T00:00:00.000Z');
    smtp!.hold = true;
    await travelTo(new Date(day + 9 * HOUR + 5 * 60_000));
    await expect.poll(() => smtp!.held.length, { timeout: 30_000 }).toBe(1);

    // An answer's evaluation is interactive work: it completes on the reserved slot while the reminder still waits.
    const during = await answer(projectId, 't1');
    expect((await client.getExercise(projectId, during.exerciseId)).phase).toBe('evaluated');
    expect(smtp!.messages).toEqual([]);
    expect(smtp!.held).toHaveLength(1);
    smtp!.release();
    await expect.poll(() => smtp!.messages.length, { timeout: 30_000 }).toBe(1);
    expect(smtp!.messages[0]).toMatch(new RegExp(`^To: .*${EMAIL.replace('.', '\\.')}`, 'mi'));

    // A second reminder the same day is allowed by the configured limit of two, a third is not.
    await travelTo(new Date(day + 10 * HOUR));
    await expect.poll(() => smtp!.messages.length, { timeout: 30_000 }).toBe(2);
    await travelTo(new Date(day + 11 * HOUR));
    await expect.poll(async () => (await client.getReminderPreferences()).delivery.lastCheckedAt, { timeout: 30_000 }).toBe(now.toISOString());
    expect(smtp!.messages).toHaveLength(2);

    // The answer during the first delivery answered it; the 10:00 reminder and the next day's are unanswered: with a configured stop of
    // two, the third day sends nothing until real study.
    await travelTo(new Date(day + 24 * HOUR + 9 * HOUR + 5 * 60_000));
    await expect.poll(() => smtp!.messages.length, { timeout: 30_000 }).toBe(3);
    await travelTo(new Date(day + 48 * HOUR + 9 * HOUR + 5 * 60_000));
    await expect.poll(async () => (await client.getReminderPreferences()).delivery.lastCheckedAt, { timeout: 30_000 }).toBe(now.toISOString());
    expect((await client.getReminderPreferences()).delivery).toMatchObject({ state: 'stopped_until_study', unansweredCount: 2 });
    expect(smtp!.messages).toHaveLength(3);
    expect(environment!.logs).not.toContain(EMAIL);
  }, 900_000);

  it('evaluates an opt-out without a job, and counts a reminder of unknown outcome for its day but never as unanswered', async () => {
    await start({ reminders: { maxPerDay: 1, stopAfterUnanswered: 3 } });
    await client.setReminderPreferences({ commandId: newCommandId(), enabled: false, channel: null, localTime: null, timeZone: 'UTC' });
    await travelTo(new Date(now.getTime() + HOUR));
    await expect.poll(async () => (await client.getReminderPreferences()).delivery.lastCheckedAt, { timeout: 30_000 }).toBe(now.toISOString());
    const database = createDatabase(environment!.databaseUrl);
    try {
      // An opt-out sends nothing: its check takes no job, no worker slot and no execution row.
      expect((await database.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM worker_executions WHERE work_type = 'review_reminder'")).rows[0]!.n).toBe(0);
      // The fallback for histories written before V06 reads the learner's answers through an index, not a scan of every administration.
      expect((await database.pool.query("SELECT 1 FROM pg_indexes WHERE tablename = 'exercise_administrations' AND indexdef LIKE '%(account_id)%'")).rowCount).toBe(1);

      // Two reminders delivered and one whose delivery never reported back, none answered by study, with a stop after three.
      await client.setReminderPreferences({ commandId: newCommandId(), enabled: true, channel: 'email', localTime: '00:00', timeZone: 'UTC' });
      const accountId = (await database.pool.query<{ id: string }>('SELECT id FROM accounts WHERE email = $1', [EMAIL])).rows[0]!.id;
      for (const [localDate, status] of [['2025-12-30', 'sent'], ['2025-12-31', 'sent'], ['2026-01-01', 'sending']] as const) {
        await database.pool.query(
          `INSERT INTO reminder_deliveries (id, account_id, channel, local_date, ordinal, status, scheduled_at, sent_at)
           VALUES ($1, $2, 'email', $3::date, 1, $4, $5, CASE WHEN $4 = 'sent' THEN $5::timestamptz END)`,
          [crypto.randomUUID(), accountId, localDate, status, `${localDate}T09:00:00.000Z`],
        );
      }
      expect((await client.getReminderPreferences()).delivery).toMatchObject({ state: 'idle', unansweredCount: 2 });
      // The worker reads the same state as the page: not stopped, only nothing due today.
      const { decision } = await claimReminder(database.pool, { accountId, now, services: { email: true, push: false }, limits: { maxPerDay: 1, stopAfterUnanswered: 3, retryAfterFailureMinutes: 15 } });
      expect(decision).toEqual({ send: false, reason: 'nothing_due' });

      // An opted-in learner checked every minute with nothing to send leaves no execution row: only a delivery takes a worker slot.
      await travelTo(new Date(now.getTime() + 60_000));
      await expect.poll(async () => (await client.getReminderPreferences()).delivery.lastCheckedAt, { timeout: 30_000 }).toBe(now.toISOString());
      expect((await database.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM worker_executions WHERE work_type = 'review_reminder'")).rows[0]!.n).toBe(0);
    } finally {
      await database.pool.end();
    }
  }, 600_000);

  it('gives up quickly on an SMTP server that never answers, waits before trying again, and never resends a message of unknown outcome', async () => {
    await start({ workerConcurrency: 2, workerInteractiveReserved: 1 });
    const projectId = await approvedProject();
    await answer(projectId, 't1');
    await answer(projectId, 't2');
    await client.setReminderPreferences({ commandId: newCommandId(), enabled: true, channel: 'email', localTime: '09:00', timeZone: 'UTC' });

    // A month later, past the hour, the server accepts the connection and never greets: the attempt holds the only general slot.
    const day = Date.parse('2026-02-02T00:00:00.000Z');
    smtp!.mode = 'silent';
    await travelTo(new Date(day + 9 * HOUR + 5 * 60_000));
    await expect.poll(() => smtp!.silentConnections, { timeout: 30_000 }).toBe(1);
    // The worker gives up within seconds, not nodemailer's default minutes, and frees the slot.
    await expect.poll(() => smtp!.abandoned, { timeout: 15_000 }).toBe(1);
    const database = createDatabase(environment!.databaseUrl);
    // The claim and the check are written together: once the check is visible, so is every delivery it claimed.
    const deliveries = async () => (await database.pool.query<{ status: string }>('SELECT status FROM reminder_deliveries ORDER BY scheduled_at')).rows.map(({ status }) => status);
    try {
      await expect.poll(deliveries, { timeout: 30_000 }).toEqual(['failed']);

      // A minute later the failure is too recent: the learner is checked, the server is not tried again.
      await travelTo(new Date(now.getTime() + 60_000));
      await expect.poll(async () => (await client.getReminderPreferences()).delivery.lastCheckedAt, { timeout: 30_000 }).toBe(now.toISOString());
      expect(await deliveries()).toEqual(['failed']);
      expect(smtp!.silentConnections).toBe(1);

      // Past the wait the server takes the message and drops the connection before acknowledging it: delivered or not, nobody knows.
      smtp!.mode = 'drop';
      await travelTo(new Date(now.getTime() + 20 * 60_000));
      await expect.poll(() => smtp!.dropped.length, { timeout: 30_000 }).toBe(1);
      // At most once: the day's reminder stays spent, so no second copy later that day.
      await expect.poll(deliveries, { timeout: 30_000 }).toEqual(['failed', 'sending']);
      smtp!.mode = 'answer';
      await travelTo(new Date(now.getTime() + 60 * 60_000));
      await expect.poll(async () => (await client.getReminderPreferences()).delivery.lastCheckedAt, { timeout: 30_000 }).toBe(now.toISOString());
      expect(await deliveries()).toEqual(['failed', 'sending']);
      expect(smtp!.dropped).toHaveLength(1);
      expect(smtp!.messages).toEqual([]);
      expect((await client.getReminderPreferences()).delivery).toMatchObject({ state: 'idle', unansweredCount: 0 });
      expect(environment!.logs).not.toContain(EMAIL);
    } finally {
      await database.pool.end();
    }
  }, 900_000);
});
