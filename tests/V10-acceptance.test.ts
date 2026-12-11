// File: tests/V10-acceptance.test.ts
// Acceptance test di V10.
//
// API esercitate:
// - GET /api/account/return-plan → { prompt: boolean, decision: 'saved' | 'declined' | null, returnPlan: { text, updatedAt } | null };
//   `prompt` vale true dal primo activate_session di studio (in qualunque progetto) finché il riquadro non viene mostrato una volta
//   o il learner sceglie;
// - POST /api/commands/present_return_plan { commandId }: il riquadro è sullo schermo, la sua unica presentazione è registrata;
// - POST /api/commands/save_return_plan { commandId, text, reminder? } (text = il completamento di «Quando ___, faccio le review»;
//   reminder = { enabled, channel, localTime, timeZone? } passato al servizio di set_reminder_preferences, tutto o niente);
//   lo stesso comando fa «Modifica» da «Oggi» e dalle impostazioni, anche dopo «Non ora»;
// - POST /api/commands/decline_return_plan { commandId } («Non ora»);
// - GET /api/review-plan espone la riga di «Oggi» come `returnPlan: { text } | null`.
// Esempi cliccabili, tastiera, lettore di schermo e il Tutor che aspetta la scelta restano al flusso Playwright.
//
// Modifiche dell'implementer (V10, revisione):
// - «una sola volta» (spec): il commento diceva «finché il learner non sceglie»; ora il riquadro mostrato una volta non torna, anche
//   senza scelta. Il test 1 registra la presentazione dopo il primo «Parti da qui» e controlla che `prompt` torni false con
//   `decision` null; il test 2 fa lo stesso prima dei due «Non ora», che restano accettati sul riquadro già mostrato.
// - asserzioni rese discriminanti: codice d'errore `channel_unavailable` del salvataggio rifiutato, preferenze identiche a prima
//   (non solo `enabled`), ricevute di «Non ora» e del salvataggio dalle impostazioni con `reminder: null`.
// - i log non contengono il piano né la sua modifica.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment, type TestEnvironmentOptions } from '../packages/testing/src/index';

const EMAIL = 'v10-learner@example.test';
const PASSWORD = 'a-long-v10-password';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TARGET_IDS = ['t1', 't2'];
const PLAN = 'finisco il caffe del mattino';
const NEW_PLAN = 'chiudo il portatile la sera';
const performanceId = crypto.randomUUID();

type Jar = { cookie: string };
type ReturnPlanView = { prompt: boolean; decision: 'saved' | 'declined' | null; returnPlan: { text: string; updatedAt: string } | null };
type ReminderPreferences = { enabled: boolean; channel: 'email' | 'push' | null; localTime: string | null; timeZone: string; availableChannels: ('email' | 'push')[] };
type TodayPlan = { returnPlan?: { text: string } | null };
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };

let now = new Date('2026-01-02T03:04:05.000Z');
let environment: TestEnvironment | undefined;
let client: MentatClient;
let jar: Jar = { cookie: '' };
let provider: Server | undefined;
let providerUrl = '';
let smtp: { url: string; messages: string[]; close(): Promise<void> } | undefined;

function fetchWith(cookies: Jar): typeof fetch {
  return async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookies.cookie) headers.set('cookie', cookies.cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookies.cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  };
}

const recallItem = {
  itemId: 'v10-recall', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2,
  type: 'completion', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?', ordered: true,
  spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 60, version: 1, status: 'draft',
};

function userText(input: ProviderInput): string {
  const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
}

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
      const preparation = JSON.parse(userText(input)) as { draft?: object };
      output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
    } else if (input.model === 'generator') {
      const preparation = JSON.parse(userText(input)) as { itemId?: string; targetId?: string; targetRevision?: string };
      name = 'submit_exercise_draft';
      output = { item: { ...recallItem, itemId: preparation.itemId ?? recallItem.itemId, knowledgeTarget: preparation.targetId ?? 't1', targetRevision: preparation.targetRevision ?? '1' } };
    } else if (input.model === 'solver') {
      name = 'submit_solver_feedback';
      output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
    } else if (input.model === 'tutor') {
      name = 'explain';
      output = { conceptId: 'joins', intent: 'Rispondere senza toccare il profilo', presentation: { message: 'Va bene, intanto ripassiamo la LEFT JOIN.' } };
    } else if (input.model === 'summary') {
      output = { summary: 'Stavamo studiando le join.' };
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

// SMTP capture at the system boundary (same protocol subset as tests/V06-acceptance.test.ts).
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

describe('V10 acceptance: il piano «se… allora» si chiede una sola volta e si salva solo con «Salva»', () => {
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
    jar = { cookie: '' };
    now = new Date('2026-01-02T03:04:05.000Z');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => now }, ...options });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: fetchWith(jar) });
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
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [
      ['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'],
      ['tutor', 'tutor'], ['continuity_summary', 'summary'],
    ] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
  }

  async function travelTo(instant: Date): Promise<void> {
    now = instant;
    await environment!.restart();
    jar = { cookie: '' };
    client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: fetchWith(jar) });
    await client.login({ identifier: EMAIL, password: PASSWORD });
  }

  async function getJson<T>(path: string, cookies: Jar = jar): Promise<T> {
    const response = await fetchWith(cookies)(`${environment!.baseUrl}${path}`);
    expect(response.status).toBe(200);
    return await response.json() as T;
  }

  async function learnerCommand(command: string, body: object, cookies: Jar = jar): Promise<Response> {
    return fetchWith(cookies)(`${environment!.baseUrl}/api/commands/${command}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  }

  const returnPlanView = (cookies: Jar = jar) => getJson<ReturnPlanView>('/api/account/return-plan', cookies);

  async function approvedProject(topic: string): Promise<string> {
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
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
    return projectId;
  }

  /** «Parti da qui»: the first study session of the project. */
  async function startStudy(projectId: string, studyClient: MentatClient = client): Promise<void> {
    const snapshot = await studyClient.getProject(projectId);
    await studyClient.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: snapshot.focus.activationVersion, nodeId: 'joins' });
  }

  async function answer(projectId: string, targetId: string): Promise<void> {
    // The learner already passed the target at level 1: the study exercise is the level-2 recall item.
    await seedStudyPass(environment!.databaseUrl, { projectId, targetId, at: now });
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
    await client.submitExerciseAnswer(projectId, {
      commandId: newCommandId(), exerciseId,
      answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } },
    });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
  }

  it('chiede il piano al primo «Parti da qui», lo salva solo con «Salva» e i promemoria rileggono la modifica', async () => {
    smtp = await createSmtpCapture();
    await start({ smtp: { url: smtp.url, from: 'no-reply@example.test' }, limits: { reminders: { maxPerDay: 1, stopAfterUnanswered: 3 } } });

    // Né il primo accesso né la sola approvazione della roadmap fanno comparire il riquadro.
    expect(await returnPlanView()).toEqual({ prompt: false, decision: null, returnPlan: null });
    const projectId = await approvedProject('Join SQL');
    expect((await returnPlanView()).prompt).toBe(false);

    // Al primo «Parti da qui» compare, prima del primo turno del Tutor.
    await startStudy(projectId);
    expect(await returnPlanView()).toEqual({ prompt: true, decision: null, returnPlan: null });
    // Via API il Tutor non parte da solo: che il primo turno aspetti la scelta lo prova tests/e2e/V10-return-plan.spec.ts.
    expect(((await client.getProject(projectId)).conversation?.entries ?? []).filter((entry) => entry.author === 'tutor')).toEqual([]);
    // Il riquadro compare e la presentazione è registrata: non sarà chiesto di nuovo, anche se il learner lascia senza scegliere.
    const presented = await learnerCommand('present_return_plan', { commandId: newCommandId() });
    expect(presented.status).toBe(200);
    expect(await presented.json()).toMatchObject({ status: 'completed', presented: true });
    expect(await returnPlanView()).toEqual({ prompt: false, decision: null, returnPlan: null });

    // Un canale che l'istanza non offre è rifiutato e non si salva nulla, nemmeno il piano.
    const preferencesBefore = await getJson<ReminderPreferences>('/api/account/reminder-preferences');
    expect(preferencesBefore.availableChannels).toEqual(['email']);
    const refused = await learnerCommand('save_return_plan', {
      commandId: newCommandId(), text: PLAN, reminder: { enabled: true, channel: 'push', localTime: '09:00', timeZone: 'Europe/Rome' },
    });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.status).toBeLessThan(500);
    expect(await refused.json()).toMatchObject({ error: 'channel_unavailable' });
    expect(await returnPlanView()).toEqual({ prompt: false, decision: null, returnPlan: null });
    expect(await getJson<ReminderPreferences>('/api/account/reminder-preferences')).toEqual(preferencesBefore);

    // «Salva» con «Ricordamelo alle 09:00» via email: piano e promemoria insieme, idempotente.
    const save = { commandId: newCommandId(), text: PLAN, reminder: { enabled: true, channel: 'email', localTime: '09:00', timeZone: 'Europe/Rome' } };
    const saved = await learnerCommand('save_return_plan', save);
    expect(saved.status).toBeLessThan(300);
    const savedReceipt = await saved.json() as unknown;
    expect(await (await learnerCommand('save_return_plan', save)).json()).toEqual(savedReceipt);
    expect(await returnPlanView()).toMatchObject({ prompt: false, decision: 'saved', returnPlan: { text: PLAN } });
    expect(await getJson<ReminderPreferences>('/api/account/reminder-preferences')).toMatchObject({ enabled: true, channel: 'email', localTime: '09:00', timeZone: 'Europe/Rome' });
    expect((await getJson<TodayPlan>('/api/review-plan')).returnPlan).toMatchObject({ text: PLAN });

    // Review in scadenza un mese dopo: il promemoria delle 09:05 a Roma ripete il piano.
    await answer(projectId, 't1');
    await answer(projectId, 't2');
    const day = Date.parse('2026-02-02T00:00:00.000Z');
    await travelTo(new Date(day + 8 * HOUR + 5 * 60_000));
    await expect.poll(() => smtp!.messages.length, { timeout: 60_000 }).toBe(1);
    const firstReminder = smtp.messages[0]!;
    expect(firstReminder).toContain(PLAN);

    // «Modifica» da «Oggi»: il nuovo testo è riletto dal profilo, da «Oggi» e dal promemoria successivo; il promemoria resta com'era.
    const edited = await learnerCommand('save_return_plan', { commandId: newCommandId(), text: NEW_PLAN });
    expect(edited.status).toBeLessThan(300);
    expect(await returnPlanView()).toMatchObject({ prompt: false, decision: 'saved', returnPlan: { text: NEW_PLAN } });
    expect((await getJson<TodayPlan>('/api/review-plan')).returnPlan).toMatchObject({ text: NEW_PLAN });
    expect(await getJson<ReminderPreferences>('/api/account/reminder-preferences')).toMatchObject({ enabled: true, channel: 'email', localTime: '09:00' });
    await travelTo(new Date(day + DAY + 8 * HOUR + 5 * 60_000));
    await expect.poll(() => smtp!.messages.length, { timeout: 60_000 }).toBe(2);
    expect(smtp.messages[1]).toContain(NEW_PLAN);
    expect(smtp.messages[1]).not.toContain(PLAN);
    // Già consegnato: la modifica non lo tocca (documentale: la cattura SMTP non può cambiare).
    expect(smtp.messages[0]).toBe(firstReminder);
    // The plan is the learner's own text: it reaches the reminders, never a log.
    expect(environment!.logs).not.toContain(PLAN);
    expect(environment!.logs).not.toContain(NEW_PLAN);
  }, 900_000);

  it('«Non ora» non salva un piano, la domanda non torna in altro progetto o browser, la chat non lo crea e le impostazioni sì', async () => {
    await start({});
    const first = await approvedProject('Join SQL');
    const second = await approvedProject('Join avanzate');
    expect((await returnPlanView()).prompt).toBe(false);

    await startStudy(first);
    expect((await returnPlanView()).prompt).toBe(true);
    // Il riquadro è mostrato (una volta), poi due schede premono «Non ora».
    expect((await learnerCommand('present_return_plan', { commandId: newCommandId() })).status).toBe(200);
    expect(await returnPlanView()).toEqual({ prompt: false, decision: null, returnPlan: null });
    const preferencesBefore = await getJson<ReminderPreferences>('/api/account/reminder-preferences');

    // Due schede premono «Non ora» insieme: vince l'una o l'altra, l'altra riceve 409 o la stessa decisione;
    // il retry del comando vincente ripete la sua ricevuta.
    const declines = [{ commandId: newCommandId() }, { commandId: newCommandId() }];
    const responses = await Promise.all(declines.map((command) => learnerCommand('decline_return_plan', command)));
    expect(responses.every((response) => response.status < 300 || response.status === 409)).toBe(true);
    const winner = responses.findIndex((response) => response.status < 300);
    expect(winner).toBeGreaterThanOrEqual(0);
    const declineReceipt = await responses[winner]!.json() as unknown;
    expect(declineReceipt).toMatchObject({ status: 'completed', decision: 'declined', reminder: null });
    expect(await (await learnerCommand('decline_return_plan', declines[winner]!)).json()).toEqual(declineReceipt);
    const declined = await returnPlanView();
    expect(declined).toEqual({ prompt: false, decision: 'declined', returnPlan: null });
    expect((await getJson<TodayPlan>('/api/review-plan')).returnPlan ?? null).toBeNull();
    expect(await getJson<ReminderPreferences>('/api/account/reminder-preferences')).toEqual(preferencesBefore);

    // Un messaggio in chat non crea il piano.
    const session = await client.getProject(first);
    const known = new Set((session.conversation?.entries ?? []).map((entry) => entry.entryId));
    await client.sendTutorMessage(first, {
      commandId: newCommandId(), sessionId: session.focus.activeSessionId!, expectedActivationVersion: session.focus.activationVersion,
      text: 'Quando finisco di cenare, faccio le review.',
    });
    await expect.poll(async () => {
      const conversation = (await client.getProject(first)).conversation;
      return conversation?.status === 'idle' && conversation.entries.some((entry) => entry.author === 'tutor' && !known.has(entry.entryId));
    }, { timeout: 60_000 }).toBe(true);
    expect(await returnPlanView()).toEqual(declined);

    // Un altro browser e il primo studio in un altro progetto: la domanda non torna.
    const otherJar: Jar = { cookie: '' };
    const otherBrowser = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: fetchWith(otherJar) });
    await otherBrowser.login({ identifier: EMAIL, password: PASSWORD });
    await startStudy(second, otherBrowser);
    expect(await returnPlanView(otherJar)).toEqual(declined);
    expect(await returnPlanView()).toEqual(declined);

    // Dalle impostazioni il learner può comunque salvarlo più tardi; compare in «Oggi».
    const later = await learnerCommand('save_return_plan', { commandId: newCommandId(), text: PLAN }, otherJar);
    expect(later.status).toBeLessThan(300);
    expect(await later.json()).toMatchObject({ status: 'completed', decision: 'saved', reminder: null });
    expect(await returnPlanView()).toMatchObject({ prompt: false, decision: 'saved', returnPlan: { text: PLAN } });
    expect((await getJson<TodayPlan>('/api/review-plan')).returnPlan).toMatchObject({ text: PLAN });
    expect(await getJson<ReminderPreferences>('/api/account/reminder-preferences')).toEqual(preferencesBefore);
  }, 900_000);
});
