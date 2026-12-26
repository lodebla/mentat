import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { openTab, reloadConversation } from '../../packages/testing/src/browser';
import { seedStudyPass } from '../../packages/testing/src/index';

const answer = 'Conserva le righe di sinistra anche senza corrispondenza, usando NULL a destra.';
const item = {
  itemId: 'e10-browser-open', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 3, type: 'open_short', prompt: 'Quale join conserva i clienti senza ordini, e perché?',
  referenceAnswer: 'Una LEFT JOIN conserva tutti i clienti e usa NULL per gli ordini assenti.',
  evaluation: { criteria: [{ id: 'c1', text: 'Conserva le righe di sinistra' }, { id: 'c2', text: 'Descrive i NULL senza corrispondenza' }] },
  estimatedDurationSeconds: 90, version: 1, status: 'draft',
};
let provider: Server;
let endpoint = '';
const performanceId = crypto.randomUUID();
/** Reviewer replies in order: a certain rejection, then two faults that exhaust the cycle; afterwards a verdict. */
const reviewerScript: ('busy' | 'fault')[] = ['busy', 'fault', 'fault'];
let reviewerCalls = 0;
const tutorRequests: string[] = [];

test.beforeAll(async () => {
  provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input: { tools: { function: { name: string } }[] } = JSON.parse(body);
      const names = input.tools.map((tool) => tool.function.name);
      const name = names.includes('ask') ? 'ask' : names[0]!;
      if (name === 'submit_verdict') {
        reviewerCalls++;
        const step = reviewerScript.shift();
        if (step === 'busy') {
          response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3' });
          response.end(JSON.stringify({ error: { message: 'Rate limit reached' } }));
          return;
        }
        if (step === 'fault') {
          response.writeHead(500, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'provider failed' } }));
          return;
        }
      }
      if (name === 'ask') tutorRequests.push(body);
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Applicare le join', requiredLevel: 3 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
        : name === 'ask' ? { conceptId: 'joins', intent: 'Ragionare', presentation: { message: tutorRequests.length === 1 ? 'Ragioniamo sulle join.' : 'Intanto proseguiamo con le join.' }, response: { kind: 'free_text' } }
        : name === 'submit_verdict' ? { criteria: [{ id: 'c1', met: true, quote: 'Conserva le righe di sinistra' }, { id: 'c2', met: true, quote: 'senza corrispondenza, usando NULL a destra' }], misconceptions: [], flags: [] }
        : name === 'submit_exercise_draft' ? { item }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Scenario applicativo determinabile.', unresolvedSubstantialIssue: false, item };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'e10', object: 'chat.completion.chunk', created: 1, model: 'e10', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"e10","object":"chat.completion.chunk","created":1,"model":"e10","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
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

test('a failed evaluation is not a grade, stays reachable from three places and a retry grades the same answer once', async ({ page }) => {
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
  await page.getByLabel('Email').fill('e10-browser@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('an-e10-browser-password');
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
    const disclosures: { role: string; disclosureId: string }[] = await (await fetch('/api/account/provider-disclosures')).json();
    for (const disclosure of disclosures) await fetch('/api/account/provider-disclosures', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: disclosure.role, disclosureId: disclosure.disclosureId }) });
    return statuses;
  }, endpoint);
  expect(configured).toEqual([201, 201, 201, 201, 201]);
  const cookie = (await page.context().cookies()).map((entry) => `${entry.name}=${entry.value}`).join('; ');
  const client = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL E10', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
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
  const { refs } = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' });
  const exerciseId = refs.exerciseId!;
  const panel = page.getByTestId('exercise-panel');
  await panel.getByLabel('Risposta', { exact: true }).fill(answer);
  await panel.getByTestId('exercise-submit').click();
  await panel.getByRole('button', { name: 'Facile', exact: true }).click();

  // A certain rejection is a visible, bounded wait; then two faults end the cycle without a grade.
  await expect(panel.getByTestId('exercise-provider-busy')).toContainText(/Il provider è occupato, nuovo tentativo tra \d+ s/);
  await expect(panel.getByRole('alert')).toContainText('Valutazione non disponibile: non è un tuo errore');
  await expect(panel.getByRole('button', { name: 'Riprova valutazione' })).toBeVisible();
  await expect(panel.getByText(/Corretta|In parte|Errata/)).toHaveCount(0);
  expect(reviewerCalls).toBe(3);

  // The chat is available again and the Tutor receives no verdict to judge.
  // The Tutor first returns by itself with a new question: a draft begun before it, also while it is still streaming (hidden text),
  // would have to choose which one it answers.
  await expect(page.getByRole('paragraph').filter({ hasText: 'Intanto proseguiamo con le join.' })).toBeVisible();
  const turnsBefore = tutorRequests.length;
  await page.getByLabel('Messaggio al Tutor').fill('Intanto andiamo avanti.');
  await page.getByRole('button', { name: 'Invia', exact: true }).click();
  await expect.poll(() => tutorRequests.length).toBeGreaterThan(turnsBefore);
  expect(tutorRequests.at(-1)).toContain('Intanto andiamo avanti.');
  expect(tutorRequests.at(-1)).not.toContain('criterionVerdicts');

  // Session history, the «valutazioni da riprendere» card and the node detail open the same administration.
  await page.getByRole('button', { name: 'Roadmap', exact: true }).click();
  const resumed = page.getByRole('dialog').getByTestId('exercise-panel');
  await expect(page.getByRole('heading', { name: '1 valutazione da riprendere' })).toBeVisible();
  await page.getByTestId('evaluations-to-resume').getByTestId(`resume-evaluation-${exerciseId}`).click();
  await expect(resumed).toHaveAttribute('data-exercise-id', exerciseId);
  await page.getByRole('dialog').getByRole('button', { name: 'Indietro' }).click();
  // The session history lives in «Sessioni»; resuming from it opens the administration back in «Roadmap».
  await openTab(page, 'Sessioni');
  await page.getByTestId(`session-resume-evaluation-${exerciseId}`).click();
  await expect(resumed).toHaveAttribute('data-exercise-id', exerciseId);
  await page.getByRole('dialog').getByRole('button', { name: 'Indietro' }).click();
  await page.getByRole('list', { name: 'Nodi della roadmap' }).getByRole('button', { name: /^Join/ }).click();
  await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByTestId(`resume-evaluation-${exerciseId}`).click();
  await expect(resumed).toHaveAttribute('data-exercise-id', exerciseId);

  // The retry grades the original answer once, without asking difficulty again.
  await resumed.getByRole('button', { name: 'Riprova valutazione' }).click();
  await expect(resumed.getByRole('heading', { name: 'Corretta', exact: true })).toBeVisible();
  await expect(resumed.getByText(`La tua risposta: ${answer}`, { exact: true })).toBeVisible();
  expect(reviewerCalls).toBe(4);
  const history = await client.getProjectEventHistory(projectId, undefined, 100);
  expect(history.events.filter((event) => event.type === 'exercise_evaluation_completed' && event.data.exerciseId === exerciseId)).toHaveLength(1);
  await page.getByRole('dialog').getByRole('button', { name: 'Indietro' }).click();
  await expect(page.getByRole('region', { name: /^Dettaglio del nodo / })).toBeVisible();
  await expect(page.getByTestId('evaluations-to-resume')).toHaveCount(0);
});
