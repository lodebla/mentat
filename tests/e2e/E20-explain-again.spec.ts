// E20: after two non-pass test-out trials of a target the offer «Spiegami di nuovo questo» comes before the third, with no trial open.
// Choosing it reuses the existing Tutor conversation (an explanation, no evaluation); ignoring it opens the planned trial, answered as usual.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { Locator } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { openOnlyProject } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

const MESSAGE = 'Una sottoquery è una query dentro un’altra query.';

let provider: Server;
let client: MentatClient;
let projectId = '';
let cookie = '';
let generated = 0;
const performanceId = crypto.randomUUID();

test.describe.configure({ mode: 'serial' });
test.beforeAll(async ({ baseURL }) => {
  provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const names = input.tools.map((tool) => tool.function.name);
      const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
      const preparation = names[0] === 'submit_exercise_draft' || names[0] === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; level?: number; draft?: object } : {};
      let name = names[0]!;
      let output: unknown;
      if (names.includes('explain')) {
        name = 'explain';
        output = { conceptId: 'joins', intent: 'Spiegare di nuovo il target senza valutare', presentation: { message: MESSAGE } };
      } else if (name === 'propose_roadmap') output = { version: '1', concepts: [
        { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
        { id: 'subqueries', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
      ], targets: [
        { id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 },
        { id: 't2', conceptId: 'subqueries', revision: '1', statement: 'Richiamare una sottoquery', requiredLevel: 2 },
      ], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subqueries'] }] };
      else if (name === 'submit_exercise_draft') {
        generated += 1;
        output = { item: { itemId: `e20-${preparation.targetId}-${generated}`, knowledgeTarget: preparation.targetId, targetRevision: '1', difficultyBand: 'intermediate', level: preparation.level,
          prompt: `Completa il nome della join (${preparation.targetId} ${generated}).`, estimatedDurationSeconds: 45, version: 1, status: 'draft',
          memoryMeasurement: 'recall', type: 'completion', ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }] } };
      } else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      else output = { decision: 'keep', rationale: 'Esercizio determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'e20', object: 'chat.completion.chunk', created: 1, model: 'e20', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"e20","object":"chat.completion.chunk","created":1,"model":"e20","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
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
  await client.bootstrap({ code: process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!, email: 'e20-browser@example.test', password: 'an-e20-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: true, quality: false, content: false } });
  const credential = await client.saveInstanceCredential({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` });
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['tutor', 'tutor']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  const created = await client.createProject({ commandId: newCommandId(), scorePredictions: true, topic: 'SQL E20', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
  projectId = created.projectId;
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
});

test.afterAll(async () => {
  if (provider) { provider.closeAllConnections(); const closed = once(provider, 'close'); provider.close(); await closed; }
});

async function answerWrong(scope: Locator, question: 'difficulty' | 'confidence') {
  const panel = scope.getByTestId('exercise-panel');
  await panel.getByLabel('Spazio s1').fill('INNER JOIN');
  if (question === 'confidence') await panel.getByTestId('exercise-confidence').selectOption('cannot_say');
  await panel.getByTestId('exercise-submit').click();
  if (question === 'difficulty') await panel.getByTestId('exercise-difficulty-easy').click();
}

test('after two non-pass test-out trials the offer comes before the third, can be chosen without effects, and the planned trial is answered as usual', async ({ page, baseURL }) => {
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: baseURL! }]);
  await openOnlyProject(page);
  await page.getByRole('list', { name: 'Nodi della roadmap' }).getByRole('button', { name: /^Sottoquery:/ }).click();
  const testOut = page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('region', { name: 'Test-out del nodo' });
  const offer = testOut.getByRole('button', { name: 'Spiegami di nuovo questo' });

  for (let attempt = 0; attempt < 2; attempt++) {
    await testOut.getByRole('button', { name: 'Test-out del nodo' }).click();
    await expect(testOut.getByTestId('exercise-panel')).toBeVisible();
    await expect(offer).toHaveCount(0);
    await answerWrong(testOut, attempt === 0 ? 'difficulty' : 'confidence');
    await expect.poll(async () => ((await client.getProject(projectId)).exercises ?? []).filter((exercise) => exercise.phase === 'evaluated').length).toBe(attempt + 1);
    await expect(testOut.getByRole('list', { name: 'Prove del test-out' })).toContainText('Richiamare una sottoquery — livello richiesto 2: da riprendere');
  }

  await testOut.getByRole('button', { name: 'Test-out del nodo' }).click();
  await expect.poll(async () => (await client.getProject(projectId)).testOut?.explainAgain?.targetId).toBe('t2');
  await expect(offer).toBeVisible();
  await expect(testOut.getByTestId('exercise-panel')).toHaveCount(0);
  const before = await client.getProject(projectId);
  const outcomesBefore = (before.exercises ?? []).map((exercise) => [exercise.exerciseId, exercise.phase]);

  // Choosing the offer: the Tutor explains in the existing conversation; no trial is opened, graded or skipped.
  await offer.click();
  await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.some((entry) => entry.author === 'tutor' && entry.text === MESSAGE), { timeout: 30_000 }).toBe(true);
  await expect(testOut.getByRole('region', { name: 'Spiegami di nuovo questo' }).getByText(MESSAGE)).toBeVisible();
  const chosen = await client.getProject(projectId);
  expect((chosen.exercises ?? []).map((exercise) => [exercise.exerciseId, exercise.phase])).toEqual(outcomesBefore);
  expect(chosen.testOut).toMatchObject({ status: 'running', currentExerciseId: null, explainAgain: { targetId: 't2' } });
  expect(chosen.conversation?.entries.filter((entry) => entry.author === 'tutor').map((entry) => entry.action)).toEqual(['explain']);
  await expect(testOut.getByTestId('exercise-panel')).toHaveCount(0);

  // Ignoring it is answering: the planned trial opens with no offer beside it and is graded as any other.
  await testOut.getByRole('button', { name: 'Prossima prova' }).click();
  await expect(testOut.getByTestId('exercise-panel')).toBeVisible();
  await expect(offer).toHaveCount(0);
  await answerWrong(testOut, 'confidence');
  await expect.poll(async () => ((await client.getProject(projectId)).exercises ?? []).filter((exercise) => exercise.phase === 'evaluated').length).toBe(3);
  await expect(testOut.getByRole('list', { name: 'Prove del test-out' })).toContainText('Richiamare una sottoquery — livello richiesto 2: da riprendere');
});
