import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { openOnlyProject } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

// Node-detail test-out of a target: one open trial at a time, and a Reviewer wait that is shown while it lasts only.
const answer = 'Si legge il dato vecchio dalla replica in ritardo.';
const performanceId = crypto.randomUUID();

type Step = 'busy' | 'fault' | 'hold' | 'verdict';
let reviewerScript: Step[] = [];
const held: ServerResponse[] = [];
let generated = 0;
let provider: Server;
let client: MentatClient;
let projectId = '';
let cookie = '';

function stream(response: ServerResponse, name: string, args: unknown): void {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(`data: ${JSON.stringify({ id: 'fixeb', object: 'chat.completion.chunk', created: 1, model: 'fixeb', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
  response.write('data: {"id":"fixeb","object":"chat.completion.chunk","created":1,"model":"fixeb","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
  response.end('data: [DONE]\n\n');
}

const verdict = { criteria: [{ id: 'c1', met: true, quote: 'dato vecchio' }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] };

/** Releases the oldest held Reviewer call with a fault or with a verdict. */
function release(outcome: 'fault' | 'verdict'): void {
  const response = held.shift()!;
  if (outcome === 'fault') { response.writeHead(500, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'provider failed' } })); } else stream(response, 'submit_verdict', verdict);
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ baseURL }) => {
  provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const name = input.tools[0]!.function.name;
      const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; level?: number; difficultyBand?: string; draft?: object } : {};
      if (name === 'submit_verdict') {
        const step = reviewerScript.shift() ?? 'verdict';
        if (step === 'busy') { response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3' }); response.end(JSON.stringify({ error: { message: 'Rate limit reached' } })); return; }
        if (step === 'fault') { response.writeHead(500, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'provider failed' } })); return; }
        if (step === 'hold') { held.push(response); return; }
        stream(response, name, verdict);
        return;
      }
      const common = { itemId: `fixeb-browser-${++generated}`, knowledgeTarget: preparation.targetId ?? 't1', targetRevision: '1', difficultyBand: preparation.difficultyBand ?? 'intermediate', level: preparation.level ?? 2, estimatedDurationSeconds: 60, version: 1, status: 'draft' };
      const item = (preparation.level ?? 2) === 1
        ? { ...common, memoryMeasurement: 'none', type: 'multiple_choice', prompt: `Quale join conserva le righe di sinistra? (${generated})`, options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }] }
        : { ...common, memoryMeasurement: 'recall', type: 'open_short', prompt: `Perché una lettura dopo una scrittura può restituire il dato vecchio? (${generated})`,
            referenceAnswer: 'La replica letta non ha ancora ricevuto la modifica.',
            evaluation: { criteria: [{ id: 'c1', text: 'Nomina il dato vecchio', measurement: 'recall' }, { id: 'c2', text: 'Nomina il ritardo della replica', measurement: 'recall' }] } };
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare il ritardo di replica', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Spiegare il ritardo', conceptIds: ['joins'] }] }
        : name === 'submit_exercise_draft' ? { item }
        : name === 'submit_solver_feedback' ? { answer: 'La replica è in ritardo.', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      stream(response, name, args);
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
  await client.bootstrap({ code: process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!, email: 'fixeb-browser@example.test', password: 'a-fixeb-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: true, quality: false, content: false } });
  const credential = await client.saveInstanceCredential({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` });
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  const created = await client.createProject({ commandId: newCommandId(), scorePredictions: true, topic: 'SQL FIXEB browser', goal: { expectedKnowledge: 'Repliche', expectedCapabilities: 'Spiegare il ritardo' } });
  projectId = created.projectId;
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Spiegare il ritardo' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.every((entry) => entry.status !== 'pending') && !!(await client.getProject(projectId)).exercisePreparations?.length, { timeout: 60_000 }).toBe(true);
});

test.afterAll(async () => {
  for (const response of held.splice(0)) response.destroy();
  if (provider) { provider.closeAllConnections(); const closed = once(provider, 'close'); provider.close(); await closed; }
});

test.beforeEach(async ({ page, baseURL }) => {
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: baseURL! }]);
  await openOnlyProject(page);
  await page.getByRole('list', { name: 'Nodi della roadmap' }).getByRole('button', { name: /^Join/ }).click();
});

const verifyTarget = (page: Page) => page.getByRole('button', { name: 'Verifica questo obiettivo: Spiegare il ritardo di replica' });
const trials = async () => (await client.getProject(projectId)).exercises ?? [];
const openTrials = async () => (await trials()).filter((entry) => entry.phase !== 'evaluated' && entry.phase !== 'error');

/** Starts a trial from the node detail and returns the panel that shows it. */
async function startTrial(page: Page) {
  const before = (await trials()).length;
  await verifyTarget(page).click();
  await expect.poll(async () => (await trials()).length).toBe(before + 1);
  const panel = page.getByRole('region', { name: /^Dettaglio del nodo / }).getByTestId('exercise-panel');
  await expect(panel).toHaveAttribute('data-exercise-id', (await openTrials())[0]!.exerciseId);
  return panel;
}

async function answerAndClose(panel: Locator, question: 'difficulty' | 'confidence') {
  await panel.getByLabel('Risposta', { exact: true }).fill(answer);
  if (question === 'confidence') await panel.getByTestId('exercise-confidence').selectOption('skip');
  await panel.getByTestId('exercise-submit').click();
  if (question === 'difficulty') await panel.getByRole('button', { name: 'Facile', exact: true }).click();
}

test('a second request does not hide the open trial behind another one', async ({ page }) => {
  const panel = await startTrial(page);
  const [opened] = await openTrials();
  // The button is still enabled: pressing it again points to the open trial instead of creating a hidden second one.
  await verifyTarget(page).click();
  await expect(page.getByText('Hai già una prova aperta: rispondi prima a quella.', { exact: true })).toBeVisible();
  expect((await openTrials()).map((entry) => entry.exerciseId)).toEqual([opened!.exerciseId]);
  await expect(panel).toHaveAttribute('data-exercise-id', opened!.exerciseId);
  await answerAndClose(panel, 'difficulty');
  await expect(panel.getByRole('heading', { name: /In parte|Corretta/ })).toBeVisible();
  expect(await openTrials()).toEqual([]);
});

test('a certain Reviewer rejection is announced on the trial of the node detail', async ({ page }) => {
  reviewerScript = ['busy', 'verdict'];
  const panel = await startTrial(page);
  await answerAndClose(panel, 'confidence');
  await expect(panel.getByTestId('exercise-provider-busy')).toContainText(/Il provider è occupato, nuovo tentativo tra \d+ s/);
  await expect(panel.getByRole('heading', { name: /In parte|Corretta/ })).toBeVisible();
});

test('the wait notice ends with the wait and is not reused by the retry cycle', async ({ page }) => {
  reviewerScript = ['busy', 'hold', 'fault', 'hold'];
  const panel = await startTrial(page);
  await answerAndClose(panel, 'confidence');
  await expect(panel.getByTestId('exercise-provider-busy')).toContainText(/nuovo tentativo tra \d+ s/);
  // The wait is over and the next call is still pending: the evaluation goes on, the notice does not.
  await expect.poll(() => held.length).toBe(1);
  await expect(panel.getByTestId('exercise-evaluating')).toBeVisible();
  await expect(panel.getByTestId('exercise-provider-busy')).toHaveCount(0);

  // The cycle fails; the retry starts a new cycle that does not show the notice of the previous one.
  release('fault');
  await expect(panel.getByRole('alert')).toContainText('Valutazione non disponibile: non è un tuo errore');
  await panel.getByRole('button', { name: 'Riprova valutazione' }).click();
  await expect.poll(() => held.length).toBe(1);
  await expect(panel.getByTestId('exercise-evaluating')).toBeVisible();
  await expect(panel.getByTestId('exercise-provider-busy')).toHaveCount(0);
  release('verdict');
  await expect(panel.getByRole('heading', { name: /In parte|Corretta/ })).toBeVisible();
});
