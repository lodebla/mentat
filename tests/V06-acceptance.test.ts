// Acceptance tests of V06. APIs exercised:
// - GET /api/account/study-activity → { lastStudyActivity: { activityId, kind, occurredAt, projectId, targetIds } | null,
//   pause: { state: 'first_access' | 'no_pause' | 'significant_pause', thresholdHours } }.
// - GET /api/account/reminder-preferences → { enabled, channel, localTime, timeZone, availableChannels,
//   delivery: { lastCheckedAt, state: 'idle' | 'stopped_until_study', unansweredCount } }.
// - POST /api/commands/set_reminder_preferences { commandId, enabled, channel, localTime, timeZone? } (learner command, idempotent).
// - GET /api/admin/diagnostics → { reminders: { email: { available, reason } } }.
// - Project fact `study_activity_recorded` with causedBy = the command that produced the activity.
// - Limit keys `significantPauseHours` and `reminders: { maxPerDay, stopAfterUnanswered }` in config/limits.json.
// - The worker evaluates reminders when it starts, so every clock jump is a restart (as in V04).
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import type { AcceptedReceipt } from '../packages/contract/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment, type TestEnvironmentOptions } from '../packages/testing/src/index';

const EMAIL = 'v06-learner@example.test';
const PASSWORD = 'a-long-v06-password';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TARGET_IDS = ['t1', 't2'];
const performanceId = crypto.randomUUID();

type StudyActivity = {
  lastStudyActivity: { activityId: string; kind: string; occurredAt: string; projectId: string; targetIds: string[] } | null;
  pause: { state: 'first_access' | 'no_pause' | 'significant_pause'; thresholdHours: number };
};
type ReminderPreferences = {
  enabled: boolean;
  channel: 'email' | 'push' | null;
  localTime: string | null;
  timeZone: string;
  availableChannels: ('email' | 'push')[];
  delivery: { lastCheckedAt: string | null; state: 'idle' | 'stopped_until_study'; unansweredCount: number };
};
type HistoryEvent = { type: string; seq: number; causedBy?: string; data: Record<string, unknown> };
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };

let now = new Date('2026-01-02T03:04:05.000Z');
let environment: TestEnvironment | undefined;
let client: MentatClient;
let cookie = '';
let provider: Server | undefined;
let providerUrl = '';
let smtp: { url: string; messages: string[]; close(): Promise<void> } | undefined;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const recallItem = {
  itemId: 'v06-recall',
  knowledgeTarget: 't1',
  targetRevision: '1',
  memoryMeasurement: 'recall',
  difficultyBand: 'intermediate',
  level: 2,
  type: 'completion',
  prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  ordered: true,
  spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
  estimatedDurationSeconds: 60,
  version: 1,
  status: 'draft',
};

function userText(input: ProviderInput): string {
  const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
}

// Answers are chosen by the configured model (one model per role), never by guessing from the prompt.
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
    } else if (input.model === 'generator' && name === 'submit_exercise_decision') {
      // The exercise generator itself takes the final decision after the solver's feedback (apps/worker/src/exercise-preparation.ts).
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

// SMTP capture at the system boundary (same protocol subset as tests/accounts.test.ts).
async function createSmtpCapture(): Promise<{ url: string; messages: string[]; close(): Promise<void> }> {
  const messages: string[] = [];
  const server = createTcpServer((socket) => {
    let buffer = '';
    let receiving = false;
    socket.write('220 mentat-test ESMTP\r\n');
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      while (true) {
        if (receiving) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          messages.push(buffer.slice(0, end).replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/gi, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))));
          buffer = buffer.slice(end + 5);
          receiving = false;
          socket.write('250 message accepted\r\n');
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
  return {
    url: `smtp://127.0.0.1:${address.port}`,
    messages,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

describe('V06 acceptance: effective study activity and opt-in email reminders', () => {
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

  async function start(options: Partial<TestEnvironmentOptions>): Promise<void> {
    cookie = '';
    now = new Date('2026-01-02T03:04:05.000Z');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => now }, ...options });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: EMAIL, password: PASSWORD, birthYear: 1990 });
    if (smtp) {
      // With SMTP the bootstrap account signs in only after verifying its address; the capture then starts empty.
      await expect.poll(() => smtp!.messages.length).toBeGreaterThan(0);
      const token = smtp.messages[0]?.match(/[?&]token=([A-Za-z0-9_-]+)/)?.[1];
      if (!token) throw new Error('The verification email did not contain its one-time token.');
      await client.verifyEmail({ token });
      await client.login({ identifier: EMAIL, password: PASSWORD });
      smtp.messages.length = 0;
    }
    await environment.runCli(
      ['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'],
      `${providerUrl}\n`,
    );
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [
      ['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'],
    ] as const) {
      await client.configureModel({
        role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model,
        endpointCredentialId, apiKeyCredentialId: null, parameters: {},
      });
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
    // Opening the app: a login is an access, never study.
    await client.login({ identifier: EMAIL, password: PASSWORD });
  }

  async function getJson<T>(path: string): Promise<T> {
    const response = await authenticatedFetch(`${environment!.baseUrl}${path}`);
    expect(response.status).toBe(200);
    return await response.json() as T;
  }

  async function learnerCommand(command: string, body: object): Promise<Response> {
    return authenticatedFetch(`${environment!.baseUrl}/api/commands/${command}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  }

  async function historyOf(projectId: string): Promise<HistoryEvent[]> {
    const events: HistoryEvent[] = [];
    for (let before: number | undefined; ;) {
      const page = await client.getProjectEventHistory(projectId, before, 100);
      events.push(...(page.events as unknown as HistoryEvent[]));
      if (page.nextBefore === null) break;
      before = page.nextBefore;
    }
    return events;
  }

  async function approvedProject(): Promise<string> {
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Join SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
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

  /** One effective study activity: an answer saved and evaluated. Returns the answer command, reusable for a retry. */
  async function answer(projectId: string, targetId: string): Promise<{ commandId: string; exerciseId: string }> {
    // The learner already passed the target at level 1: the study exercise is the level-2 recall item.
    await seedStudyPass(environment!.databaseUrl, { projectId, targetId, at: now });
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
    const command = {
      commandId: newCommandId(),
      exerciseId,
      answer: { kind: 'answer' as const, response: { type: 'completion' as const, answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } },
    };
    await client.submitExerciseAnswer(projectId, command);
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    return { commandId: command.commandId, exerciseId };
  }

  it('moves effective activity only on study, once per command, and measures the pause in UTC at more than 48 hours', async () => {
    await start({ limits: { significantPauseHours: 48 } });

    // First access is not a return, and reminders without an email service are unavailable but harmless.
    expect(await getJson<StudyActivity>('/api/account/study-activity')).toEqual({
      lastStudyActivity: null,
      pause: { state: 'first_access', thresholdHours: 48 },
    });
    const diagnostics = await getJson<{ reminders: { email: { available: boolean; reason: string } } }>('/api/admin/diagnostics');
    expect(diagnostics.reminders.email).toMatchObject({ available: false, reason: expect.any(String) });
    const preferences = await getJson<ReminderPreferences>('/api/account/reminder-preferences');
    expect(preferences).toMatchObject({ enabled: false, channel: null, timeZone: 'UTC', availableChannels: [] });
    const refused = await learnerCommand('set_reminder_preferences', { commandId: newCommandId(), enabled: true, channel: 'email', localTime: '09:00' });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.status).toBeLessThan(500);

    const projectId = await approvedProject();
    expect((await getJson<StudyActivity>('/api/account/study-activity')).lastStudyActivity).toBeNull();

    const studiedAt = now.toISOString();
    const { commandId, exerciseId } = await answer(projectId, 't1');
    const afterStudy = await getJson<StudyActivity>('/api/account/study-activity');
    expect(afterStudy.lastStudyActivity).toMatchObject({ occurredAt: studiedAt, projectId, targetIds: ['t1'], activityId: expect.any(String) });

    // Retrying the very same command and restarting the processes do not duplicate the fact.
    await client.submitExerciseAnswer(projectId, {
      commandId, exerciseId,
      answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } },
    });
    await travelTo(now);
    const recorded = (await historyOf(projectId)).filter(({ type }) => type === 'study_activity_recorded');
    expect(recorded.filter(({ causedBy }) => causedBy === commandId)).toHaveLength(1);
    expect((await getJson<StudyActivity>('/api/account/study-activity')).lastStudyActivity).toEqual(afterStudy.lastStudyActivity);

    // At exactly 48 hours: logins, reloads and page returns do not move the activity, and no pause yet.
    await travelTo(new Date(Date.parse(studiedAt) + 48 * HOUR));
    await getJson('/api/review-plan');
    await client.getProject(projectId);
    await getJson('/api/review-plan');
    expect(await getJson<StudyActivity>('/api/account/study-activity')).toEqual({
      lastStudyActivity: afterStudy.lastStudyActivity,
      pause: { state: 'no_pause', thresholdHours: 48 },
    });

    // One second later the pause is significant.
    await travelTo(new Date(Date.parse(studiedAt) + 48 * HOUR + 1_000));
    expect((await getJson<StudyActivity>('/api/account/study-activity')).pause.state).toBe('significant_pause');

    // Study keeps working without an email service, and identity never reaches technical logs.
    await answer(projectId, 't2');
    expect((await getJson<StudyActivity>('/api/account/study-activity')).lastStudyActivity).toMatchObject({ targetIds: ['t2'], occurredAt: now.toISOString() });
    expect(environment!.logs).not.toContain(EMAIL);
  }, 600_000);

  it('sends opt-in email reminders at the learner hour only with due reviews, once a day, and stops after three until real study', async () => {
    smtp = await createSmtpCapture();
    await start({
      smtp: { url: smtp.url, from: 'no-reply@example.test' },
      limits: { reminders: { maxPerDay: 1, stopAfterUnanswered: 3 } },
    });
    const projectId = await approvedProject();
    await answer(projectId, 't1');
    await answer(projectId, 't2');

    const defaults = await getJson<ReminderPreferences>('/api/account/reminder-preferences');
    expect(defaults).toMatchObject({ enabled: false, channel: null, timeZone: 'UTC', availableChannels: ['email'] });

    const optIn = { commandId: newCommandId(), enabled: true, channel: 'email', localTime: '09:00', timeZone: 'Europe/Rome' };
    const optInResponse = await learnerCommand('set_reminder_preferences', optIn);
    expect(optInResponse.status).toBeLessThan(300);
    const retry = await learnerCommand('set_reminder_preferences', optIn);
    expect(await retry.json()).toEqual(await optInResponse.json());

    // Past 09:00 in Rome but nothing is due yet: no send.
    await travelTo(new Date('2026-01-02T08:05:00.000Z'));
    await expect.poll(async () => (await getJson<ReminderPreferences>('/api/account/reminder-preferences')).delivery.lastCheckedAt, { timeout: 60_000 })
      .toBe(now.toISOString());
    expect(smtp.messages).toEqual([]);

    // Reviews are due a month later; 08:30 in Rome is before the chosen hour.
    const day = Date.parse('2026-02-02T00:00:00.000Z');
    await travelTo(new Date(day + 7.5 * HOUR));
    await expect.poll(async () => (await getJson<ReminderPreferences>('/api/account/reminder-preferences')).delivery.lastCheckedAt, { timeout: 60_000 })
      .toBe(now.toISOString());
    expect(smtp.messages).toEqual([]);
    const activityBefore = (await getJson<StudyActivity>('/api/account/study-activity')).lastStudyActivity;

    // 09:05 in Rome: exactly one email, even with a second worker scheduling the same day concurrently.
    await travelTo(new Date(day + 8 * HOUR + 5 * 60_000));
    await expect.poll(() => smtp!.messages.length, { timeout: 60_000 }).toBe(1);
    await environment!.startWorker();
    await travelTo(new Date(day + 8 * HOUR + 15 * 60_000));
    await environment!.startWorker();
    await expect.poll(async () => (await getJson<ReminderPreferences>('/api/account/reminder-preferences')).delivery.lastCheckedAt, { timeout: 60_000 })
      .toBe(now.toISOString());
    expect(smtp.messages).toHaveLength(1);

    const message = smtp.messages[0]!;
    expect(message).toMatch(new RegExp(`^To: .*${EMAIL.replace('.', '\\.')}`, 'mi'));
    expect(message).not.toMatch(/streak|\bpunti\b|\bpunteggio\b/i);
    expect(message).not.toMatch(/\b\d+\s+(review|ripass|eserciz|arretrat)/i);
    // Receiving a reminder is not study.
    expect((await getJson<StudyActivity>('/api/account/study-activity')).lastStudyActivity).toEqual(activityBefore);

    // Second and third unanswered days.
    await travelTo(new Date(day + DAY + 8 * HOUR + 5 * 60_000));
    await expect.poll(() => smtp!.messages.length, { timeout: 60_000 }).toBe(2);
    await travelTo(new Date(day + 2 * DAY + 8 * HOUR + 5 * 60_000));
    await expect.poll(() => smtp!.messages.length, { timeout: 60_000 }).toBe(3);

    // Fourth day: stopped; the login done by travelTo is an access and does not lift the stop.
    await travelTo(new Date(day + 3 * DAY + 8 * HOUR + 5 * 60_000));
    await expect.poll(async () => (await getJson<ReminderPreferences>('/api/account/reminder-preferences')).delivery, { timeout: 60_000 })
      .toMatchObject({ lastCheckedAt: now.toISOString(), state: 'stopped_until_study', unansweredCount: 3 });
    expect(smtp.messages).toHaveLength(3);

    // Fifth day: study before the hour lifts the stop, and the reminder comes back at 09:00 Rome.
    await travelTo(new Date(day + 4 * DAY + 7.5 * HOUR));
    expect((await getJson<ReminderPreferences>('/api/account/reminder-preferences')).delivery.state).toBe('stopped_until_study');
    await answer(projectId, 't1');
    expect((await getJson<ReminderPreferences>('/api/account/reminder-preferences')).delivery.state).toBe('idle');
    await travelTo(new Date(day + 4 * DAY + 8 * HOUR + 5 * 60_000));
    await expect.poll(() => smtp!.messages.length, { timeout: 60_000 }).toBe(4);

    // Opting out stops every further send.
    await learnerCommand('set_reminder_preferences', { commandId: newCommandId(), enabled: false, channel: 'email', localTime: '09:00', timeZone: 'Europe/Rome' });
    await travelTo(new Date(day + 5 * DAY + 8 * HOUR + 5 * 60_000));
    await expect.poll(async () => (await getJson<ReminderPreferences>('/api/account/reminder-preferences')).delivery.lastCheckedAt, { timeout: 60_000 })
      .toBe(now.toISOString());
    expect(smtp.messages).toHaveLength(4);
    expect(environment!.logs).not.toContain(EMAIL);
  }, 900_000);
});
