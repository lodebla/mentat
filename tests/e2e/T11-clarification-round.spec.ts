// T11 in the browser: a clarification round shows only the single explanation of the Tutor (an `ask` it tried first is
// refused and never appears), repeats, and the free message bar stays off before, during and after the rounds.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { reloadConversation } from '../../packages/testing/src/browser';
import { seedStudyPass } from '../../packages/testing/src/exercises';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

const open = {
  itemId: 't11-browser-open', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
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
let clarificationAttempts = 0;
const provider = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
  request.on('end', () => {
    const input: { tools: { function: { name: string } }[] } = JSON.parse(body);
    const names = input.tools.map((tool) => tool.function.name);
    let name = names.includes('ask') ? 'ask' : names[0]!;
    if (name === 'ask') tutorAsks++;
    // Only the first attempt of the first round tries the forbidden action.
    if (name === 'explain' && clarificationAttempts++ === 0) name = 'ask';
    else if (name === 'explain') explanations++;
    const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare le join', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
      : name === 'ask' ? { conceptId: 'joins', intent: 'Ragionare', presentation: { message: names.length === 1 ? 'Domanda vietata durante il chiarimento.' : `Domanda del Tutor numero ${tutorAsks}.` }, response: { kind: 'free_text' } }
      : name === 'explain' ? { conceptId: 'joins', intent: 'Chiarire il testo', presentation: { message: `Chiarimento numero ${explanations}: la destra è la seconda tabella.` } }
      : name === 'submit_exercise_draft' ? { item: open }
      : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
      : { decision: 'keep', rationale: 'Determinabile.', unresolvedSubstantialIssue: false, item: open };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 't11', object: 'chat.completion.chunk', created: 1, model: 't11', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"t11","object":"chat.completion.chunk","created":1,"model":"t11","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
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
  await client.bootstrap({ code: process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!, email: 't11-browser@example.test', birthYear: 1990, password: 'a-t11-browser-password' });
  const credential = await fetch(`${baseURL}/api/admin/credentials`, { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` }) });
  const { credentialId } = await credential.json() as { credentialId: string };
  for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor', 'reviewer'] as const) await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  ({ projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL T11', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } }));
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.some((entry) => entry.status === 'admitted')).toBe(true);
  // The study exercise is one level above the highest pass: a level-1 pass brings the open level-2 item. It comes before the server's
  // fixed clock (2026-01-02T03:04:05Z), as an earlier answer would.
  await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId: 't1', at: new Date('2026-01-02T03:00:00.000Z') });
  const focus = (await client.getProject(projectId)).focus;
  await client.startTutor(projectId, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion });
  await expect.poll(async () => (await client.getProject(projectId)).conversation?.status).toBe('idle');
});
test.afterAll(async () => { const closed = once(provider, 'close'); provider.close(); await closed; });

test('each press shows one explanation, refuses a forbidden action silently, repeats, and keeps the free bar off', async ({ page }) => {
  const url = new URL(origin);
  const [name, ...value] = cookie.split('=');
  await page.context().addCookies([{ name: name!, value: value.join('='), url: url.origin }]);
  await page.goto('/');
  const telemetry = page.getByTestId('telemetry-choice-submit');
  if (await telemetry.isVisible()) await telemetry.click();
  // The project's link opens its conversation.
  await page.locator('[data-testid^="home-project-"]').click();
  await expect(page.getByText(`Domanda del Tutor numero ${tutorAsks}.`)).toBeVisible();
  const bar = page.getByLabel('Messaggio al Tutor');
  await expect(bar).toBeVisible();
  const asksBefore = tutorAsks;
  await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' });
  const panel = page.getByTestId('exercise-panel');
  await expect(panel.getByRole('heading', { name: open.prompt })).toBeFocused();
  await expect(bar).toHaveCount(0);

  const draft = 'Le righe di sinistra restano';
  await panel.getByLabel('Risposta', { exact: true }).fill(draft);
  for (const [index, question] of ['Cosa sono le colonne di destra?', 'E se la tabella di destra è vuota?', 'La sinistra è la prima tabella?'].entries()) {
    await panel.getByRole('button', { name: 'La domanda non è chiara', exact: true }).click();
    await panel.getByLabel('Cosa non hai capito?').fill(question);
    await panel.getByTestId('exercise-clarification-send').click();
    const round = panel.getByTestId(`exercise-clarification-${index + 1}`);
    await expect(round).toContainText(question);
    await expect(round).toContainText(`Chiarimento numero ${index + 1}`);
    await expect(bar).toHaveCount(0);
    await expect(panel.getByTestId('exercise-open-answer')).toHaveValue(draft);
  }
  // The refused `ask` of the first round is nowhere, and the rounds asked the conversation nothing.
  await expect(page.getByText('Domanda vietata durante il chiarimento.')).toHaveCount(0);
  expect(tutorAsks).toBe(asksBefore);
  expect(explanations).toBe(3);
  // The seeded level-1 pass and the open exercise.
  expect((await client.getProject(projectId)).exercises).toHaveLength(2);

  // After a reload the exercise is still the same one with its three rounds, and the bar is still off.
  await reloadConversation(page);
  await expect(page.getByTestId('exercise-panel').getByTestId('exercise-clarification-3')).toContainText('Chiarimento numero 3');
  await expect(page.getByLabel('Messaggio al Tutor')).toHaveCount(0);
});
