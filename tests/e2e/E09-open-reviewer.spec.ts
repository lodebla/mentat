import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { reloadConversation } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { seedStudyPass } from '../../packages/testing/src/index';

const answer = 'Conserva le righe di sinistra anche senza corrispondenza, usando NULL a destra.';
const item = {
  itemId: 'e09-browser-open', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 3, type: 'open_short', prompt: 'Progetta una query che conservi clienti senza ordini: quale join useresti e perché?',
  referenceAnswer: 'Una LEFT JOIN conserva tutti i clienti e usa NULL per gli ordini assenti.',
  evaluation: { criteria: [{ id: 'c1', text: 'Conserva le righe di sinistra' }, { id: 'c2', text: 'Descrive i NULL senza corrispondenza' }] },
  estimatedDurationSeconds: 90, version: 1, status: 'draft',
};
let provider: Server;
let endpoint = '';
const performanceId = crypto.randomUUID();
let reviewerCalls = 0;
const tutorRequests: string[] = [];
// The reviewer answers only once the browser has shown the evaluation in progress.
const reviewerGate = Promise.withResolvers<void>();
// The Tutor's return turn after the outcome (its second turn) answers only once the reference answer is open.
const returnGate = Promise.withResolvers<void>();

test.beforeAll(async () => {
  provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input: { tools: { function: { name: string } }[] } = JSON.parse(body);
      const names = input.tools.map((tool) => tool.function.name);
      const name = names.includes('ask') ? 'ask' : names[0]!;
      if (name === 'submit_verdict') reviewerCalls++;
      if (name === 'ask') tutorRequests.push(body);
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Applicare le join', requiredLevel: 3 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
        : name === 'ask' ? { conceptId: 'joins', intent: 'Ragionare', presentation: { message: tutorRequests.length === 1 ? 'Ragioniamo sulle join.' : 'Hai spiegato correttamente perché non perdi i clienti senza ordini.' }, response: { kind: 'free_text' } }
        : name === 'submit_verdict' ? { criteria: [{ id: 'c1', met: true, quote: 'Conserva le righe di sinistra' }, { id: 'c2', met: true, quote: 'senza corrispondenza, usando NULL a destra' }], misconceptions: [], flags: [] }
        : name === 'submit_exercise_draft' ? { item }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Scenario applicativo determinabile.', unresolvedSubstantialIssue: false, item };
      const reply = () => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(`data: ${JSON.stringify({ id: 'e09', object: 'chat.completion.chunk', created: 1, model: 'e09', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
        response.write('data: {"id":"e09","object":"chat.completion.chunk","created":1,"model":"e09","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
        response.end('data: [DONE]\n\n');
      };
      if (name === 'submit_verdict') void reviewerGate.promise.then(reply);
      else if (name === 'ask' && tutorRequests.length === 2) void returnGate.promise.then(reply);
      else reply();
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Provider unavailable');
  endpoint = `http://127.0.0.1:${address.port}/v1`;
});

test.afterAll(async () => {
  const closed = once(provider, 'close');
  provider.close();
  await closed;
});

test('an L3 open answer gets a reviewer outcome, with original text and didactic feedback from the Tutor', async ({ page }) => {
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
  await page.getByLabel('Email').fill('e09-browser@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('an-e09-browser-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
  const configured = await page.evaluate(async (value) => {
    const credential = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value }) });
    const { credentialId }: { credentialId: string } = await credential.json();
    const statuses = [];
    for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor', 'reviewer']) {
      const result = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} }) });
      statuses.push(result.status);
    }
    // Nobody confirms the providers' information here: an open answer goes to the reviewer at once.
    return statuses;
  }, endpoint);
  expect(configured).toEqual([201, 201, 201, 201, 201]);
  const cookie = (await page.context().cookies()).map((entry) => `${entry.name}=${entry.value}`).join('; ');
  const client = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL E09', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  // The code serves level 3 only after a level-2 pass, seeded before the server's fixed clock so it stays behind the exercise served next.
  await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId: 't1', level: 2, at: new Date('2026-01-02T03:00:00.000Z') });
  await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 3 });
  // The worker fills the pool on its own too, and the provider drafts one item id: which preparation admits it depends on their order.
  await expect.poll(async () => {
    const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
    return preparations.some((entry) => entry.status === 'admitted' && entry.itemId === item.itemId) ? 'admitted' : JSON.stringify(preparations.map(({ status, level, failure }) => ({ status, level, failure })));
  }, { timeout: 30_000 }).toBe('admitted');
  await reloadConversation(page);
  await expect(page.getByText('Ragioniamo sulle join.')).toBeVisible();
  await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' });
  const panel = page.getByTestId('exercise-panel');
  await expect(panel.getByRole('heading', { name: item.prompt })).toBeFocused();
  await expect(panel.getByTestId('exercise-submit')).toBeDisabled();
  await panel.getByLabel('Risposta', { exact: true }).fill(answer);
  await panel.getByTestId('exercise-submit').click();
  await expect(panel.getByRole('group', { name: 'Quanto ti è sembrato difficile?' })).toBeFocused();
  await expect(panel.getByText('Corretta', { exact: true })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Non so dirlo', exact: true }).click();
  await expect(panel.getByTestId('exercise-evaluating')).toContainText(/Valutazione in corso… \d+ s/);
  reviewerGate.resolve();
  await expect(panel.getByRole('heading', { name: 'Corretta', exact: true })).toBeFocused();
  await expect(panel.getByText(`La tua risposta: ${answer}`, { exact: true })).toBeVisible();
  await expect(panel.getByText(/Soluzione:/)).toHaveCount(0);
  // The outcome says why: each criterion, met or not, with the words of the answer that meet it; the reference answer on request.
  const criteria = panel.getByRole('list', { name: 'Criteri di valutazione' });
  await expect(criteria.getByRole('listitem')).toHaveCount(2);
  await expect(panel.getByTestId('exercise-criterion-c1')).toContainText('Soddisfatto: Conserva le righe di sinistra');
  await expect(panel.getByTestId('exercise-criterion-c2')).toContainText('Nella tua risposta: «senza corrispondenza, usando NULL a destra»');
  await panel.getByText('Risposta di riferimento', { exact: true }).click();
  await expect(panel.getByText(item.referenceAnswer, { exact: true })).toBeVisible();
  // The Tutor's return message lands below the outcome while the reference answer is open: the answer stays open.
  returnGate.resolve();
  // The Tutor's message, not the hidden text of a reply still streaming.
  await expect(page.getByRole('paragraph').filter({ hasText: 'Hai spiegato correttamente perché non perdi i clienti senza ordini.' })).toBeVisible();
  await expect(panel.getByText(item.referenceAnswer, { exact: true })).toBeVisible();
  expect(reviewerCalls).toBe(1);
  await page.getByLabel('Messaggio al Tutor').fill('Commenta la mia risposta.');
  await page.getByRole('button', { name: 'Invia', exact: true }).click();
  await expect(page.getByText('Hai spiegato correttamente perché non perdi i clienti senza ordini.')).toBeVisible();
  expect(tutorRequests.at(-1)).toContain('criterionVerdicts');
  expect(tutorRequests.at(-1)).toContain('Conserva le righe di sinistra');
  expect(tutorRequests.at(-1)).toContain(answer);
  expect(reviewerCalls).toBe(1);
});
