// FIXT13 finding 2: «Spiegami di nuovo questo» of a pretest may be answered with a prediction, and the panel it was asked from
// lets the learner choose, locks the choice and shows the result, without opening another trial or producing evidence.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { Locator } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { openOnlyProject } from '../../packages/testing/src/browser';
import { probeDraft, probeVerdict } from '../../packages/testing/src/exercises';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

const MESSAGE = 'Prima prova a prevedere.';
const QUESTION = 'Che cosa restituisce una LEFT JOIN senza corrispondenze?';
const options = ['Nessuna riga', 'Le righe di sinistra con NULL a destra', 'Il prodotto cartesiano'];
const RESULT = 'Le righe di sinistra restano, con NULL a destra.';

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
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; level?: number; difficultyBand?: string; concept?: object; draft?: object } : {};
      let name = names[0]!;
      let output: unknown;
      if (names.includes('explain')) {
        name = 'artifact';
        output = { conceptId: 'joins', intent: 'Prevedere', presentation: { message: MESSAGE }, artifact: { type: 'predict', question: QUESTION, options, reveal: { text: RESULT } } };
      } else if (name === 'propose_roadmap') output = { version: '1', concepts: [
        { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
        { id: 'subqueries', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
      ], targets: [
        { id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 },
        { id: 't2', conceptId: 'subqueries', revision: '1', statement: 'Richiamare una sottoquery', requiredLevel: 2 },
      ], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subqueries'] }] };
      else if (name === 'submit_exercise_draft') {
        generated += 1;
        // A pretest probe (it comes with its concept) is a short open question; any other request a completion.
        output = { item: preparation.concept ? probeDraft(preparation, generated) : { itemId: `fixt13-${preparation.targetId}-${generated}`, knowledgeTarget: preparation.targetId, targetRevision: '1', difficultyBand: preparation.difficultyBand ?? 'intermediate', level: preparation.level,
          prompt: `Completa il nome della join (${preparation.targetId} ${generated}).`, estimatedDurationSeconds: 45, version: 1, status: 'draft',
          memoryMeasurement: 'recall', type: 'completion', ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }] } };
      } else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      else if (name === 'submit_verdict') output = probeVerdict(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join(''));
      else output = { decision: 'keep', rationale: 'Esercizio determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'fixt13', object: 'chat.completion.chunk', created: 1, model: 'fixt13', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"fixt13","object":"chat.completion.chunk","created":1,"model":"fixt13","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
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
  await client.bootstrap({ code: process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!, email: 'fixt13-again@example.test', password: 'a-fixt13-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: true, quality: false, content: false } });
  const credential = await client.saveInstanceCredential({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` });
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['tutor', 'tutor'], ['reviewer', 'reviewer']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  const created = await client.createProject({ commandId: newCommandId(), topic: 'SQL FIXT13', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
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

/** A wrong open answer to the pretest probe. */
async function answerWrong(scope: Locator) {
  const panel = scope.getByTestId('exercise-panel');
  await panel.getByTestId('exercise-open-answer').fill('Spariscono.');
  await panel.getByTestId('exercise-submit').click();
  await panel.getByTestId('exercise-difficulty-easy').click();
}

test('a prediction answering «Spiegami di nuovo questo» is chosen, locked and revealed in the pretest panel', async ({ page, baseURL }) => {
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: baseURL! }]);
  await openOnlyProject(page);
  const pretest = page.getByRole('region', { name: 'Pretest' });
  // Two failed trials on the same target, in two runs, bring the offer before the third.
  await pretest.getByRole('button', { name: 'Inizia' }).click();
  await expect(pretest.getByTestId('exercise-panel')).toBeVisible();
  await answerWrong(pretest);
  await expect.poll(async () => ((await client.getProject(projectId)).exercises ?? []).filter((exercise) => exercise.phase === 'evaluated').length).toBe(1);
  // A wrong answer on the only foundation ends the pretest by itself; its outcome stays readable.
  await expect(pretest.getByText(/^Pretest concluso: per ora non ci sono altre domande utili\./)).toBeVisible();
  await expect(pretest.getByTestId('exercise-panel').getByTestId('exercise-criterion-c1')).toBeVisible();
  await pretest.getByRole('button', { name: 'Rifai il pretest' }).click();
  await expect(pretest.getByTestId('exercise-panel')).toBeVisible();
  await answerWrong(pretest);
  await expect.poll(async () => ((await client.getProject(projectId)).exercises ?? []).filter((exercise) => exercise.phase === 'evaluated').length).toBe(2);
  await expect(pretest.getByText(/^Pretest concluso: per ora non ci sono altre domande utili\./)).toBeVisible();
  await expect(pretest.getByTestId('exercise-panel').getByTestId('exercise-criterion-c1')).toBeVisible();
  await pretest.getByRole('button', { name: 'Rifai il pretest' }).click();
  await expect(pretest.getByRole('button', { name: 'Spiegami di nuovo questo' })).toBeVisible();
  const before = await client.getProject(projectId);

  await pretest.getByRole('button', { name: 'Spiegami di nuovo questo' }).click();
  await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.some((entry) => entry.text === MESSAGE), { timeout: 30_000 }).toBe(true);
  const again = pretest.getByRole('region', { name: 'Spiegami di nuovo questo' });
  const block = again.getByRole('group', { name: QUESTION });
  await expect(block).toBeVisible();
  await expect(again.getByText(RESULT)).toHaveCount(0);
  await block.getByRole('radio', { name: options[1]! }).check();
  await block.getByRole('button', { name: 'Conferma la previsione' }).click();
  await expect(block.getByText('Previsione bloccata: hai scelto «Le righe di sinistra con NULL a destra».')).toBeVisible();
  await expect(block.getByRole('region', { name: 'Risultato' }).getByText(RESULT)).toBeVisible();

  // The server holds the choice, no trial was opened and no evidence was produced by the explanation.
  const after = await client.getProject(projectId);
  const stored = after.conversation?.entries.find((entry) => entry.text === MESSAGE)?.artifacts?.[0];
  expect(stored).toMatchObject({ type: 'predict', choice: 2 });
  expect(after.exercises).toHaveLength(before.exercises?.length ?? 0);
  expect(after.pretest).toMatchObject({ status: 'running', currentExerciseId: null });
  await page.reload();
  await expect(page.getByRole('region', { name: 'Pretest' }).getByRole('region', { name: 'Spiegami di nuovo questo' }).getByText('Previsione bloccata: hai scelto «Le righe di sinistra con NULL a destra».')).toBeVisible();
});
