import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { expect, test } from '@playwright/test';
import { openOnlyProject } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
test.describe.configure({ mode: 'serial' });

let provider: Server;
let client: MentatClient;
let projectId = '';
let cookie = '';
let failMissing = true;
const performanceId = crypto.randomUUID();
const failedDraft = Promise.withResolvers<void>();

test.beforeAll(async ({ baseURL }) => {
  provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const name = input.tools[0]!.function.name;
      const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; level?: number; itemId?: string; draft?: object } : {};
      let output: unknown;
      if (name === 'propose_roadmap') output = { version: '1', concepts: [
        { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
        { id: 'subqueries', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
      ], targets: [
        { id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 },
        { id: 't2', conceptId: 'subqueries', revision: '1', statement: 'Richiamare una sottoquery', requiredLevel: 2 },
      ], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subqueries'] }] };
      else if (name === 'submit_exercise_draft') {
        if (preparation.targetId === 't2' && failMissing) { response.writeHead(500); response.end('unavailable', () => failedDraft.resolve()); return; }
        const common = { itemId: preparation.itemId, knowledgeTarget: preparation.targetId, targetRevision: '1', difficultyBand: 'intermediate', level: preparation.level, prompt: 'Completa il nome della join che conserva le righe a sinistra.', estimatedDurationSeconds: 45, version: 1, status: 'draft' };
        output = { item: preparation.level === 1 ? { ...common, memoryMeasurement: 'none', type: 'multiple_choice', options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }] }
          : { ...common, memoryMeasurement: 'recall', type: 'completion', ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }] } };
      } else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      else output = { decision: 'keep', rationale: 'Esercizio determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'e06', object: 'chat.completion.chunk', created: 1, model: 'e06', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"e06","object":"chat.completion.chunk","created":1,"model":"e06","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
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
  await client.bootstrap({ code: process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!, email: 'e06-browser@example.test', password: 'an-e06-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: true, quality: false, content: false } });
  const credential = await client.saveInstanceCredential({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` });
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} });
  }
  const created = await client.createProject({ commandId: newCommandId(), topic: 'SQL E06 browser', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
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
  await page.getByRole('button', { name: 'Sottoquery: non ancora raccomandato', exact: true }).click();
});

test('missing test-out fails visibly without a session or synthetic outcome and survives reload', async ({ page }) => {
  await page.getByRole('button', { name: 'Verifica questo obiettivo: Richiamare una sottoquery' }).click();
  await failedDraft.promise;
  await expect(page.getByRole('button', { name: 'Prepara un nuovo esercizio', exact: true })).toBeVisible();
  await expect(page.getByText('Verifica non disponibile. Puoi continuare con la chat.', { exact: true })).toBeVisible();
  expect((await client.getProject(projectId)).focus.sessions).toEqual([]);
  expect((await client.getProject(projectId)).exercises ?? []).toEqual([]);
  await page.reload();
  // The node's detail has its address: the reload opens it again, with the failed preparation still there.
  await expect(page.getByRole('heading', { name: 'Dettaglio del nodo' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Prepara un nuovo esercizio', exact: true })).toBeVisible();
});

test('explicit preparation creates only work, then Roadmap administers its validated item without opening a session', async ({ page }) => {
  failMissing = false;
  const count = (await client.getProject(projectId)).exercisePreparations!.filter((entry) => entry.targetId === 't2').length;
  await page.getByRole('button', { name: 'Prepara un nuovo esercizio', exact: true }).click();
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations!.filter((entry) => entry.targetId === 't2').at(-1)?.status).toBe('admitted');
  const prepared = await client.getProject(projectId);
  expect(prepared.exercisePreparations!.filter((entry) => entry.targetId === 't2')).toHaveLength(count + 1);
  expect(prepared.exercises ?? []).toEqual([]);
  expect(prepared.focus.sessions).toEqual([]);
  await page.getByRole('button', { name: 'Verifica questo obiettivo: Richiamare una sottoquery' }).click();
  await expect(page.getByTestId('exercise-panel')).toBeVisible();
  await expect(page.getByTestId('exercise-panel').getByRole('heading', { name: 'Completa il nome della join che conserva le righe a sinistra.' })).toBeVisible();
  expect((await client.getProject(projectId)).focus.sessions).toEqual([]);
});
