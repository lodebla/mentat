import { createServer } from 'node:http';
import { once } from 'node:events';
import type { Page } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { reloadConversation } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { seedStudyPass } from '../../packages/testing/src/index';
import { tutorRequestContext } from '../../packages/testing/src/tutor-requests';

const matching = {
  itemId: 'e11-browser-matching', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'matching', prompt: 'Associa ogni join al suo risultato.',
  leftItems: [{ id: 'l1', text: 'LEFT JOIN', correctOptionId: 'r1' }, { id: 'l2', text: 'INNER JOIN', correctOptionId: 'r2' }, { id: 'l3', text: 'CROSS JOIN', correctOptionId: 'r3' }],
  rightOptions: [{ id: 'r1', text: 'Righe sinistre' }, { id: 'r2', text: 'Solo corrispondenze' }, { id: 'r3', text: 'Prodotto cartesiano' }, { id: 'r4', text: 'Ordine alfabetico', distractorRationale: 'Le join non ordinano.' }],
  estimatedDurationSeconds: 60, version: 1, status: 'draft',
};
const open = {
  itemId: 'e11-browser-open', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
  level: 2, type: 'open_short', prompt: 'Perché una LEFT JOIN può restituire NULL nelle colonne di destra?',
  referenceAnswer: 'Conserva le righe di sinistra senza corrispondenza e riempie con NULL la destra.',
  evaluation: { criteria: [{ id: 'c1', text: 'Righe di sinistra conservate', measurement: 'recall' }, { id: 'c2', text: 'NULL per mancata corrispondenza', measurement: 'recall' }] },
  estimatedDurationSeconds: 90, version: 1, status: 'draft',
};
let draft: typeof matching | typeof open = matching;
let client: MentatClient;
let projectId = '';
let cookie = '';
let origin = '';
const performanceId = crypto.randomUUID();
let reviewerCalls = 0;
let explanations = 0;
let tutorAsks = 0;
const provider = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
  request.on('end', () => {
    const input: { tools: { function: { name: string } }[] } = JSON.parse(body);
    const names = input.tools.map((tool) => tool.function.name);
    const tutor = names.includes('ask');
    const returned = tutor && tutorRequestContext(body)?.evento;
    const name = returned ? 'explain' : tutor ? 'ask' : names[0]!;
    if (name === 'submit_verdict') reviewerCalls++;
    if (name === 'explain' && !returned) explanations++;
    if (name === 'ask') tutorAsks++;
    const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare le join', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
      : name === 'ask' ? { conceptId: 'joins', intent: 'Ragionare', presentation: { message: `Domanda del Tutor numero ${tutorAsks}.` }, response: { kind: 'free_text' } }
      : returned ? { conceptId: 'joins', intent: 'Commentare', presentation: { message: 'Parti dalle righe della prima tabella.' } }
      : name === 'explain' ? { conceptId: 'joins', intent: 'Chiarire il testo', presentation: { message: `Chiarimento numero ${explanations}: la destra è la seconda tabella.` } }
      : name === 'submit_verdict' ? { criteria: [{ id: 'c1', met: true, quote: 'righe di sinistra restano' }, { id: 'c2', met: true, quote: 'NULL senza corrispondenza' }], misconceptions: [], flags: [] }
      : name === 'submit_exercise_draft' ? { item: draft }
      : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
      : { decision: 'keep', rationale: 'Determinabile.', unresolvedSubstantialIssue: false, item: draft };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'e11', object: 'chat.completion.chunk', created: 1, model: 'e11', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"e11","object":"chat.completion.chunk","created":1,"model":"e11","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

test.describe.configure({ mode: 'serial' });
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
  await client.bootstrap({ code: process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!, email: 'e11-browser@example.test', birthYear: 1990, password: 'an-e11-browser-password' });
  const credential = await fetch(`${baseURL}/api/admin/credentials`, { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` }) });
  const { credentialId } = await credential.json() as { credentialId: string };
  for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor', 'reviewer'] as const) await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  ({ projectId } = await client.createProject({ commandId: newCommandId(), scorePredictions: true, topic: 'SQL E11', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } }));
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  for (const [index, item] of [matching, open].entries()) {
    draft = item;
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: item.level as 1 | 2 });
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.filter((entry) => entry.status === 'admitted').length).toBe(index + 1);
  }
  const focus = (await client.getProject(projectId)).focus;
  await client.startTutor(projectId, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion });
  await expect.poll(async () => (await client.getProject(projectId)).conversation?.status).toBe('idle');
});
test.afterAll(async () => { const closed = once(provider, 'close'); provider.close(); await closed; });

async function openExercise(page: Page): Promise<void> {
  const url = new URL(origin);
  const [name, ...value] = cookie.split('=');
  await page.context().addCookies([{ name: name!, value: value.join('='), url: url.origin }]);
  await page.goto('/');
  const telemetry = page.getByTestId('telemetry-choice-submit');
  if (await telemetry.isVisible()) await telemetry.click();
  // The project's link opens its conversation.
  await page.locator('[data-testid^="home-project-"]').click();
  await expect(page.getByText(`Domanda del Tutor numero ${tutorAsks}.`)).toBeVisible();
  await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' });
}

test('«Non lo so» skips the difficulty question and the reviewer, shows the solution per element, and the session resumes', async ({ page }) => {
  await openExercise(page);
  const panel = page.getByTestId('exercise-panel');
  const asked = tutorAsks;
  await expect(panel.getByRole('heading', { name: matching.prompt })).toBeFocused();
  await panel.getByRole('button', { name: 'Non lo so', exact: true }).click();
  await expect(panel.getByRole('heading', { name: 'Non risposta: hai scelto «Non lo so»', exact: true })).toBeFocused();
  await expect(panel.getByText('Quanto ti è sembrato difficile?')).toHaveCount(0);
  await expect(panel.getByText('Errata')).toHaveCount(0);
  await expect(panel.getByText('Da rivedere', { exact: true })).toHaveCount(0);
  await expect(panel.getByTestId('exercise-result-l1')).toContainText('Non lo so');
  await expect(panel.getByTestId('exercise-result-l1')).toContainText('Righe sinistre');
  await expect(panel.getByTestId('exercise-result-l2')).toContainText('Solo corrispondenze');
  expect(reviewerCalls).toBe(0);
  // The Tutor comments the outcome by itself, without a question; then the ordinary resumption: the learner writes again and the Tutor answers.
  await expect(page.getByText('Parti dalle righe della prima tabella.')).toBeVisible();
  await page.getByLabel('Messaggio al Tutor').fill('Ok, andiamo avanti.');
  await page.getByRole('button', { name: 'Invia', exact: true }).click();
  await expect(page.getByText(`Domanda del Tutor numero ${asked + 1}.`)).toBeVisible();
  expect(reviewerCalls).toBe(0);
});

test('two consecutive clarification rounds bring back the question, the commands and the intact draft; the answer counts as practice', async ({ page }) => {
  // The code serves level 2 only after a level-1 pass (the «Non lo so» above is none), seeded before the server's fixed clock so it
  // stays behind the exercise served next.
  await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId: 't1', at: new Date('2026-01-02T03:00:00.000Z') });
  await openExercise(page);
  const panel = page.getByTestId('exercise-panel');
  await expect(panel.getByRole('heading', { name: open.prompt })).toBeFocused();
  const answerDraft = 'Le righe di sinistra restano';
  await panel.getByLabel('Risposta', { exact: true }).fill(answerDraft);
  for (const [index, question] of ['Cosa sono le colonne di destra?', 'E se la tabella di destra è vuota?'].entries()) {
    await panel.getByRole('button', { name: 'La domanda non è chiara', exact: true }).click();
    await expect(panel.getByTestId('exercise-clarification-send')).toBeDisabled();
    await panel.getByLabel('Cosa non hai capito?').fill(question);
    await panel.getByTestId('exercise-clarification-send').click();
    const round = panel.getByTestId(`exercise-clarification-${index + 1}`);
    await expect(round).toContainText(question);
    await expect(round).toContainText(`Chiarimento numero ${index + 1}`);
    await expect(panel.getByRole('heading', { name: open.prompt })).toBeVisible();
    // The accessible name of a filled textarea inside its label includes the value: locate it by test id.
    await expect(panel.getByTestId('exercise-open-answer')).toHaveValue(answerDraft);
    await expect(panel.getByTestId('exercise-submit')).toBeEnabled();
    await expect(panel.getByTestId('exercise-dont-know')).toBeEnabled();
    await expect(panel.getByTestId('exercise-unclear')).toBeEnabled();
  }
  expect(explanations).toBe(2);
  // The saved draft survives a reload too.
  await reloadConversation(page);
  const reloaded = page.getByTestId('exercise-panel');
  await expect(reloaded.getByTestId('exercise-open-answer')).toHaveValue(answerDraft);
  await expect(reloaded.getByTestId('exercise-clarification-2')).toContainText('Chiarimento numero 2');
  await reloaded.getByTestId('exercise-open-answer').fill(`${answerDraft}, NULL senza corrispondenza.`);
  await reloaded.getByTestId('exercise-confidence').selectOption('cannot_say');
  await reloaded.getByTestId('exercise-submit').click();
  await expect(reloaded.getByRole('heading', { name: 'Corretta', exact: true })).toBeVisible();
  await expect(reloaded.getByTestId('exercise-result-note')).toHaveText('Dopo un chiarimento: vale come pratica, non come prova');
});
