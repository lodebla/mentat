// R13: the four Roadmap entries («Parti da qui», «Studia questo nodo», «Prosegui comunque», «Prossimo nodo») converge on the
// shared node change. Each step first waits for the server fact (snapshot), then checks the node the views show.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { Page } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { openOnlyProject, openTab } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { administeredExerciseId, probeDraft, probeVerdict } from '../../packages/testing/src/exercises';
test.describe.configure({ mode: 'serial' });

let provider: Server;
let client: MentatClient;
let projectId = '';
let cookie = '';
let generated = 0;
const performanceId = crypto.randomUUID();
const titles: Record<string, string> = { joins: 'Join', query: 'Query', windows: 'Finestre' };
/** The node the pretest proposes («Parti da qui») and the other node available from the start. */
let start = '';
let other = '';
const sessions: Record<string, string> = {};

test.beforeAll(async ({ baseURL }) => {
  provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const names = input.tools.map((tool) => tool.function.name);
      const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
      const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
      let name = names[0]!;
      let output: unknown;
      if (input.model === 'roadmap') output = { version: '1', concepts: [
        { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
        { id: 'query', title: 'Query', estimatedMinutes: 30, prerequisiteIds: [] },
        { id: 'windows', title: 'Finestre', estimatedMinutes: 30, prerequisiteIds: ['query'] },
      ], targets: ['joins', 'query', 'windows'].map((conceptId) => ({ id: `${conceptId}-target`, conceptId, revision: '1', statement: `Spiegare ${titles[conceptId]}`, requiredLevel: 2 })),
      performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'query', 'windows'] }] };
      else if (input.model === 'tutor') { name = 'explain'; output = { conceptId: 'joins', intent: 'Rispondere', presentation: { message: 'Partiamo da qui.' } }; }
      else if (input.model === 'solver') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      else if (input.model === 'reviewer') output = probeVerdict(text);
      else if (input.model === 'generator') {
        const preparation = JSON.parse(text) as { targetId: string; level: number; difficultyBand?: string; concept?: object; draft?: object };
        name = names.find((tool) => tool === 'submit_exercise_draft' || tool === 'submit_exercise_decision')!;
        generated += 1;
        const common = { itemId: `r13-${preparation.targetId}-${preparation.level}-${generated}`, knowledgeTarget: preparation.targetId, targetRevision: '1', difficultyBand: preparation.difficultyBand ?? 'intermediate',
          level: preparation.level, estimatedDurationSeconds: 45, version: 1, status: 'draft' };
        output = name === 'submit_exercise_decision'
          ? { decision: 'keep', rationale: 'Esercizio determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft }
          // A pretest probe (it comes with its concept) is a short open question.
          : { item: preparation.concept ? probeDraft(preparation, generated) : preparation.level === 1
            ? { ...common, memoryMeasurement: 'none', type: 'multiple_choice', prompt: `Quale join conserva le righe a sinistra? (${generated})`,
              options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }] }
            : { ...common, memoryMeasurement: 'recall', type: 'completion', prompt: `Completa il nome della join (${generated}).`, ordered: true,
              spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }] } };
      } else { response.writeHead(500); response.end(); return; }
      const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'r13', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(chunk({ tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, null));
      response.write(chunk({}, 'tool_calls'));
      response.end('data: [DONE]\n\n');
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Provider not listening');
  client = new MentatClient({ baseUrl: baseURL!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const next = response.headers.get('set-cookie');
    if (next) cookie = next.split(';', 1)[0]!;
    return response;
  } });
  await client.bootstrap({ code: process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!, email: 'r13-browser@example.test', password: 'an-r13-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: true, quality: false, content: false } });
  const credential = await client.saveInstanceCredential({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` });
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['tutor', 'tutor'], ['reviewer', 'reviewer']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const { role, disclosureId } of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role, disclosureId });
  projectId = (await client.createProject({ commandId: newCommandId(), topic: 'SQL R13', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } })).projectId;
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
});

test.afterAll(async () => {
  if (provider) { provider.closeAllConnections(); const closed = once(provider, 'close'); provider.close(); await closed; }
});

test.beforeEach(async ({ page, baseURL }) => {
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: baseURL! }]);
  await openOnlyProject(page);
});

const snapshot = () => client.getProject(projectId);
const activeNode = async () => {
  const focus = (await snapshot()).focus;
  return focus.sessions.find((session) => session.sessionId === focus.activeSessionId)?.nodeId ?? null;
};
const screenOf = (page: Page) => page.getByRole('dialog', { name: 'Vista della roadmap' });
const nodeList = (page: Page) => page.getByRole('list', { name: 'Nodi della roadmap' });

test('il pretest interrotto propone un nodo di partenza', async () => {
  const runId = (await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' })).refs.runId!;
  await expect.poll(async () => {
    const current = await snapshot();
    return current.exercises?.find((exercise) => exercise.exerciseId === current.pretest?.currentExerciseId)?.phase;
  }, { timeout: 30_000 }).toBe('awaiting_answer');
  const exerciseId = (await snapshot()).pretest!.currentExerciseId!;
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: 'Spariscono.' } } });
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
  await client.stopPretest(projectId, { commandId: newCommandId(), runId });
  await expect.poll(async () => (await snapshot()).pretest?.proposal?.conceptId ?? null, { timeout: 30_000 }).not.toBeNull();
  start = (await snapshot()).pretest!.proposal!.conceptId;
  other = start === 'joins' ? 'query' : 'joins';
  expect(['joins', 'query']).toContain(start);
});

test('«Parti da qui» apre lo studio sul nodo proposto quando lo conferma il flusso, anche senza la risposta HTTP', async ({ page }) => {
  const pretest = page.getByRole('region', { name: 'Pretest' });
  await expect(pretest.getByTestId('pretest-proposal')).toContainText(titles[start]!);
  // The server commits the change but its answer is lost: only the stream's confirmed fact opens the study view.
  await page.route('**/commands/activate_session', async (route) => {
    await route.fetch();
    await route.abort('failed');
  });
  await pretest.getByRole('button', { name: 'Parti da qui' }).click();
  await expect.poll(activeNode).toBe(start);
  const screen = screenOf(page);
  await expect(screen.getByRole('region', { name: 'Conversazione di studio' })).toBeVisible();
  await expect(screen.getByTestId('study-active-node')).toHaveText(`Nodo attivo: ${titles[start]}`);
  await page.unroute('**/commands/activate_session');
  const focus = (await snapshot()).focus;
  expect(focus.activationVersion).toBe(1);
  expect(focus.sessions).toHaveLength(1);
  sessions[start] = focus.activeSessionId!;
  await screen.getByRole('button', { name: 'Roadmap', exact: true }).click();
  await openTab(page, 'Sessioni');
  await expect(page.getByTestId(`active-session-${projectId}`)).toHaveText(`Sessione attiva sul nodo «${titles[start]}».`);
});

test('«Prosegui comunque» e «Studia questo nodo» rispettano la disponibilità, aprono subito lo studio e spostano la chat in corso', async ({ page }) => {
  const screen = screenOf(page);
  // «Finestre» waits for «Query»: the detail offers only «Prosegui comunque», which opens it without touching the prerequisite.
  await nodeList(page).getByRole('button', { name: 'Finestre: più avanti' }).click();
  await expect(page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' })).toHaveCount(0);
  await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Prosegui comunque' }).click();
  await expect.poll(activeNode).toBe('windows');
  const opened = await snapshot();
  expect(opened.focus.access.find((grant) => grant.conceptId === 'windows')).toMatchObject({ mode: 'relaxed', reasons: [expect.objectContaining({ prerequisiteId: 'query', reason: 'learner_request', learnedTargetCount: 0 })] });
  expect(opened.focus.availability.find((entry) => entry.conceptId === 'query')).toMatchObject({ learnedTargetCount: 0 });
  sessions.windows = opened.focus.activeSessionId!;
  // One click: the study view opens on the confirmed node and keeps the outcome of the change readable.
  await expect(screen.getByTestId('study-active-node')).toHaveText('Nodo attivo: Finestre');
  await expect(page.getByText('Ora stai studiando «Finestre».').first()).toBeVisible();
  await screen.getByRole('button', { name: 'Roadmap', exact: true }).click();
  await openTab(page, 'Sessioni');
  await expect(page.getByTestId(`active-session-${projectId}`)).toHaveText('Sessione attiva sul nodo «Finestre».');
  await openTab(page, 'Roadmap');

  await nodeList(page).getByRole('button', { name: `${titles[other]}: disponibile` }).click();
  await expect(page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Prosegui comunque' })).toHaveCount(0);
  await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
  await expect.poll(activeNode).toBe(other);
  sessions[other] = (await snapshot()).focus.activeSessionId!;
  await expect(screen.getByTestId('study-active-node')).toHaveText(`Nodo attivo: ${titles[other]}`);
  await expect(page.getByText(`Ora stai studiando «${titles[other]}».`).first()).toBeVisible();
  await screen.getByRole('button', { name: 'Roadmap', exact: true }).click();

  // ONECHAT: the chat in course moves back to the proposed node; no other chat is made, and its study view opens at once.
  await nodeList(page).getByRole('button', { name: `${titles[start]}: disponibile` }).click();
  await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
  await expect.poll(activeNode).toBe(start);
  const resumed = await snapshot();
  expect(resumed.focus.activeSessionId).toBe(sessions[start]);
  expect(resumed.focus.activationVersion).toBe(4);
  expect(resumed.focus.sessions).toHaveLength(1);
  await expect(screen.getByTestId('study-active-node')).toHaveText(`Nodo attivo: ${titles[start]}`);
  expect((await snapshot()).focus.activationVersion).toBe(4);
});

let exerciseId = '';

test('una prova resta aperta sul nodo di partenza', async () => {
  const { workId } = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: `${start}-target`, level: 1 });
  await expect.poll(async () => (await snapshot()).exercisePreparations?.find((entry) => entry.workId === workId)?.status, { timeout: 30_000 }).toBe('admitted');
  // With no item ready the receipt only accepts a preparation: wait for the exercise the worker administers.
  exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: `${start}-target` }, 30_000);
  expect((await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
});

test('«Prossimo nodo» con la prova aperta: «Non lo so» al cambio e segno discreto sul nodo lasciato', async ({ page }) => {
  await page.getByRole('button', { name: 'Apri conversazione' }).click();
  const screen = screenOf(page);
  await expect(screen.getByTestId('study-active-node')).toHaveText(`Nodo attivo: ${titles[start]}`);
  await screen.locator('header').getByRole('button', { name: 'Prossimo nodo' }).click();
  const leaving = page.getByRole('dialog', { name: 'Hai un esercizio senza risposta' });
  await leaving.getByRole('button', { name: 'Scegli un nodo e rispondi “Non lo so” al cambio' }).click();
  const chooser = screen.getByRole('region', { name: 'Scelta del prossimo nodo' });
  await chooser.getByRole('button', { name: titles[other], exact: true }).click();
  await expect.poll(async () => (await snapshot()).focus.activeSessionId).toBe(sessions[other]);
  await expect(screen.getByTestId('study-active-node')).toHaveText(`Nodo attivo: ${titles[other]}`);
  expect((await snapshot()).focus.activationVersion).toBe(5);

  // The «Non lo so» outcome concludes on the node the chat left: the focus stays, the left node gets a discreet mark (decision of the orchestrator).
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 30_000 }).toBe('evaluated');
  await expect.poll(async () => (await snapshot()).focus.sessions.find((session) => session.sessionId === sessions[start])?.outcomesToSee).toEqual([exerciseId]);
  expect((await snapshot()).focus.activeSessionId).toBe(sessions[other]);
  await screen.getByRole('button', { name: 'Esercizi', exact: true }).click();
  const mini = screen.getByRole('region', { name: 'Mappa ridotta' });
  await expect(mini.getByRole('button', { name: new RegExp(`^${titles[start]}\\..*1 esito da vedere`) })).toBeVisible();
  await expect(screen.getByTestId('study-active-node')).toHaveText(`Nodo attivo: ${titles[other]}`);
  await screen.getByRole('button', { name: 'Roadmap', exact: true }).click();
  await expect(nodeList(page).getByRole('button', { name: `${titles[start]}: disponibile, 1 esito da vedere` })).toBeVisible();
});

test('dopo il ricaricamento lo snapshot mostra lo stesso nodo attivo e il segno sparisce alla ripresa', async ({ page }) => {
  const screen = screenOf(page);
  await openTab(page, 'Sessioni');
  await expect(page.getByTestId(`active-session-${projectId}`)).toHaveText(`Sessione attiva sul nodo «${titles[other]}».`);
  await openTab(page, 'Roadmap');
  await expect(nodeList(page).getByRole('button', { name: `${titles[start]}: disponibile, 1 esito da vedere` })).toBeVisible();
  await nodeList(page).getByRole('button', { name: `${titles[start]}: disponibile, 1 esito da vedere` }).click();
  await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
  await expect.poll(async () => (await snapshot()).focus.activeSessionId).toBe(sessions[start]);
  await expect(screen.getByTestId('study-active-node')).toHaveText(`Nodo attivo: ${titles[start]}`);
  await screen.getByRole('button', { name: 'Roadmap', exact: true }).click();
  await expect(nodeList(page).getByRole('button', { name: `${titles[start]}: disponibile`, exact: true })).toBeVisible();
});

test('dopo «Torna all’esercizio» la richiesta di aprire lo studio cade: un cambio arrivato da un’altra scheda non apre la vista', async ({ page }) => {
  const screen = screenOf(page);
  const { workId } = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: `${start}-target`, level: 1 });
  await expect.poll(async () => (await snapshot()).exercisePreparations?.find((entry) => entry.workId === workId)?.status, { timeout: 30_000 }).toBe('admitted');
  const openId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: `${start}-target` }, 30_000);
  const version = (await snapshot()).focus.activationVersion;

  await nodeList(page).getByRole('button', { name: `${titles[other]}: disponibile` }).click();
  await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
  const leaving = page.getByRole('dialog', { name: 'Hai un esercizio senza risposta' });
  await leaving.getByRole('button', { name: 'Torna all’esercizio' }).click();
  await expect(leaving).toHaveCount(0);
  await screen.getByRole('button', { name: 'Indietro', exact: true }).click();
  await expect(screen).toHaveCount(0);
  expect((await snapshot()).focus.activationVersion).toBe(version);

  // Another tab makes the same change at the very version the abandoned request waited for.
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: version, nodeId: other, dontKnowExerciseId: openId });
  await expect.poll(activeNode).toBe(other);
  await openTab(page, 'Sessioni');
  await expect(page.getByTestId(`active-session-${projectId}`)).toHaveText(`Sessione attiva sul nodo «${titles[other]}».`);
  await openTab(page, 'Roadmap');
  await expect(screen).toHaveCount(0);
});
