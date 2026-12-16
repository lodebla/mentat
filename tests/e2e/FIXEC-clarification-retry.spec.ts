import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { seedStudyPass } from '../../packages/testing/src/index';

const open = {
  itemId: 'fixec-open', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
  level: 2, type: 'open_short', prompt: 'Perché una LEFT JOIN può restituire NULL nelle colonne di destra?',
  referenceAnswer: 'Conserva le righe di sinistra senza corrispondenza e riempie con NULL la destra.',
  evaluation: { criteria: [{ id: 'c1', text: 'Righe di sinistra conservate', measurement: 'recall' }, { id: 'c2', text: 'NULL per mancata corrispondenza', measurement: 'recall' }] },
  estimatedDurationSeconds: 90, version: 1, status: 'draft',
};
let client: MentatClient;
let projectId = '';
let cookie = '';
let origin = '';
const performanceId = crypto.randomUUID();
let explanations = 0;
let tutorAsks = 0;
const provider = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
  request.on('end', () => {
    const input: { tools: { function: { name: string } }[] } = JSON.parse(body);
    const names = input.tools.map((tool) => tool.function.name);
    const name = names.includes('ask') ? 'ask' : names[0]!;
    if (name === 'explain') explanations++;
    if (name === 'ask') tutorAsks++;
    const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare le join', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
      : name === 'ask' ? { conceptId: 'joins', intent: 'Ragionare', presentation: { message: `Domanda del Tutor numero ${tutorAsks}.` }, response: { kind: 'free_text' } }
      : name === 'explain' ? { conceptId: 'joins', intent: 'Chiarire il testo', presentation: { message: `Chiarimento numero ${explanations}: la destra è la seconda tabella.` } }
      : name === 'submit_exercise_draft' ? { item: open }
      : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
      : { decision: 'keep', rationale: 'Determinabile.', unresolvedSubstantialIssue: false, item: open };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'fixec', object: 'chat.completion.chunk', created: 1, model: 'fixec', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"fixec","object":"chat.completion.chunk","created":1,"model":"fixec","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

test.beforeAll(async ({ baseURL }) => {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string' || !baseURL) throw new Error('Missing browser harness');
  origin = baseURL;
  client = new MentatClient({ baseUrl: baseURL, fetch: async (input, init) => {
    const headers = new Headers(init?.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    cookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? cookie;
    return response;
  } });
  await client.bootstrap({ code: process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!, email: 'fixec-browser@example.test', birthYear: 1990, password: 'a-fixec-browser-password' });
  const credential = await fetch(`${baseURL}/api/admin/credentials`, { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` }) });
  const { credentialId } = await credential.json() as { credentialId: string };
  for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor', 'reviewer'] as const) await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  ({ projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL FIXEC', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } }));
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  // The code serves level 2 only after a level-1 pass, seeded before the server's fixed clock so it stays behind the exercise served next.
  await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId: 't1', at: new Date('2026-01-02T03:00:00.000Z') });
  await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.filter((entry) => entry.status === 'admitted').length).toBe(1);
  const focus = (await client.getProject(projectId)).focus;
  await client.startTutor(projectId, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion });
  await expect.poll(async () => (await client.getProject(projectId)).conversation?.status).toBe('idle');
});
test.afterAll(async () => { const closed = once(provider, 'close'); provider.close(); await closed; });

test('a clarification retried after a lost HTTP receipt replays the same command: one round, one model call', async ({ page }) => {
  const url = new URL(origin);
  const [name, ...value] = cookie.split('=');
  await page.context().addCookies([{ name: name!, value: value.join('='), url: url.origin }]);
  await page.goto('/');
  const telemetry = page.getByTestId('telemetry-choice-submit');
  if (await telemetry.isVisible()) await telemetry.click();
  // The project's link opens its conversation.
  await page.locator('[data-testid^="home-project-"]').click();
  await expect(page.getByText(`Domanda del Tutor numero ${tutorAsks}.`)).toBeVisible();
  const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' });
  const exerciseId = receipt.refs.exerciseId!;
  const panel = page.getByTestId('exercise-panel');
  await expect(panel.getByRole('heading', { name: open.prompt })).toBeVisible();

  // The server completes the command, but the browser never receives the receipt.
  let lost = false;
  await page.route('**/commands/ask_exercise_clarification', async (route) => {
    if (lost) { await route.continue(); return; }
    lost = true;
    await route.fetch();
    await route.abort('failed');
  });
  const question = 'Cosa sono le colonne di destra?';
  await panel.getByRole('button', { name: 'La domanda non è chiara', exact: true }).click();
  await panel.getByLabel('Cosa non hai capito?').fill(question);
  await panel.getByTestId('exercise-clarification-send').click();
  await expect(panel.getByText('Richiesta di chiarimento non inviata. Riprova.')).toBeVisible();
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase === 'awaiting_answer' && (await client.getExercise(projectId, exerciseId)).clarifications?.[0]?.status, { timeout: 30_000 }).toBe('explained');

  // The form is usable again with the same question: retrying is the same request, not a new one.
  await expect(panel.getByTestId('exercise-clarification-question')).toHaveValue(question);
  await panel.getByTestId('exercise-clarification-send').click();
  await expect(panel.getByTestId('exercise-clarification-question')).toHaveCount(0);
  const view = await client.getExercise(projectId, exerciseId);
  expect(view.phase === 'awaiting_answer' ? view.clarifications : []).toHaveLength(1);
  await expect(panel.getByTestId('exercise-clarification-1')).toContainText('Chiarimento numero 1');
  expect(explanations).toBe(1);
});
