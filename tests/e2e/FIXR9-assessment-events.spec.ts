import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { expect, test } from './support/audited-test';
import { openOnlyProject } from '../../packages/testing/src/browser';
import { probeDraft } from '../../packages/testing/src/exercises';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
test.describe.configure({ mode: 'serial' });

let provider: Server;
let client: MentatClient;
let projectId = '';
let cookie = '';
let generated = 0;
const performanceId = crypto.randomUUID();

test.beforeAll(async ({ baseURL }) => {
  provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const name = input.tools[0]!.function.name;
      const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; level?: number; difficultyBand?: string; concept?: object; draft?: object } : {};
      let output: unknown;
      if (name === 'propose_roadmap') output = { version: '1', concepts: [
        { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
        { id: 'subqueries', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
      ], targets: [
        { id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 },
        { id: 't2', conceptId: 'subqueries', revision: '1', statement: 'Richiamare una sottoquery', requiredLevel: 2 },
      ], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subqueries'] }] };
      else if (name === 'submit_exercise_draft') {
        generated += 1;
        // A pretest probe (it comes with its concept) is a short open question; any other request a completion.
        output = { item: preparation.concept ? probeDraft(preparation, generated) : { itemId: `r09-${preparation.targetId}-${generated}`, knowledgeTarget: preparation.targetId, targetRevision: '1', difficultyBand: preparation.difficultyBand ?? 'intermediate', level: preparation.level,
          prompt: `Completa il nome della join (${preparation.targetId} ${generated}).`, estimatedDurationSeconds: 45, version: 1, status: 'draft',
          memoryMeasurement: 'recall', type: 'completion', ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }] } };
      } else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      else output = { decision: 'keep', rationale: 'Esercizio determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'r09', object: 'chat.completion.chunk', created: 1, model: 'r09', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"r09","object":"chat.completion.chunk","created":1,"model":"r09","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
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
  await client.bootstrap({ code: process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!, email: 'fixr9-events@example.test', password: 'an-r09-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: true, quality: false, content: false } });
  const credential = await client.saveInstanceCredential({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` });
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} });
  }
  const created = await client.createProject({ commandId: newCommandId(), topic: 'SQL FIXR9 events', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
  projectId = created.projectId;
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
});

test.afterAll(async () => {
  if (provider) { const closed = once(provider, 'close'); provider.close(); await closed; }
});

test.beforeEach(async ({ page, baseURL }) => {
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: baseURL! }]);
  await openOnlyProject(page);
});

test('another tab follows the pretest choices and its interruption without a reload', async ({ page }) => {
  const other = await page.context().newPage();
  await openOnlyProject(other);
  const pretest = page.getByRole('region', { name: 'Pretest' });
  const otherPretest = other.getByRole('region', { name: 'Pretest' });
  await expect(pretest.getByRole('button', { name: 'Salta, scelgo io' })).toBeVisible();
  await expect(otherPretest.getByRole('button', { name: 'Salta, scelgo io' })).toBeVisible();

  // The offer is skipped here: no exercise is involved, so only the pretest event can tell the other tab.
  await pretest.getByRole('button', { name: 'Salta, scelgo io' }).click();
  await expect(otherPretest.getByRole('button', { name: 'Rifai il pretest' })).toBeVisible();
  await expect(otherPretest.getByRole('button', { name: 'Salta, scelgo io' })).toHaveCount(0);

  // A pretest started here appears in the other tab, and its interruption leaves it too.
  await pretest.getByRole('button', { name: 'Rifai il pretest' }).click();
  await expect(otherPretest.getByTestId('pretest-counter')).toHaveText('Risposte: 0 su al massimo 2 domande brevi');
  await expect.poll(async () => (await client.getProject(projectId)).pretest?.currentExerciseId).toBeTruthy();
  await expect(otherPretest.getByTestId('exercise-panel')).toBeVisible();
  // This stop is still in transit when the other tab interrupts the same run and starts another.
  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const endpoint = '**/commands/stop_pretest';
  await other.route(endpoint, async (route) => {
    pending.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  await otherPretest.getByRole('button', { name: 'Interrompi' }).click();
  await pending.promise;
  await pretest.getByRole('button', { name: 'Interrompi' }).click();
  await expect(pretest.getByText(/^Pretest interrotto\./)).toBeVisible();
  await expect(otherPretest.getByText(/^Pretest interrotto\./)).toBeVisible();
  await expect(otherPretest.getByRole('button', { name: 'Interrompi' })).toHaveCount(0);

  await pretest.getByRole('button', { name: 'Rifai il pretest' }).click();
  await expect(pretest.getByTestId('exercise-panel')).toBeVisible();
  const current = (await client.getProject(projectId)).pretest!;
  const response = other.waitForResponse(endpoint);
  release.resolve();
  expect((await response).status()).toBe(409);
  await expect(otherPretest.getByText('Il pretest è cambiato.', { exact: false })).toBeVisible();
  await expect(otherPretest.getByTestId('exercise-panel')).toBeVisible();
  expect((await client.getProject(projectId)).pretest).toMatchObject({ status: 'running', runId: current.runId, currentExerciseId: current.currentExerciseId });
  await other.close();
});
