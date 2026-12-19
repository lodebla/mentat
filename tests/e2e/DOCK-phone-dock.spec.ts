import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { reloadConversation } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { seedStudyPass } from '../../packages/testing/src/index';

// A long statement: on a phone it is several screens tall, so the answer is far below its start.
const statement = Array.from({ length: 30 }, (_, index) => `${index + 1}. Il cliente ${index + 1} ha zero, uno o più ordini registrati nella tabella degli ordini del negozio.`).join('\n');
const item = {
  itemId: 'dock-open', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 3, type: 'open_short', prompt: `Progetta una query che conservi i clienti senza ordini: quale join useresti e perché?\n\n${statement}`,
  referenceAnswer: 'Una LEFT JOIN conserva tutti i clienti e usa NULL per gli ordini assenti.',
  evaluation: { criteria: [{ id: 'c1', text: 'Conserva le righe di sinistra' }, { id: 'c2', text: 'Descrive i NULL senza corrispondenza' }] },
  estimatedDurationSeconds: 90, version: 1, status: 'draft',
};
const question = 'Quale join usi di solito?';
let provider: Server;
let endpoint = '';
const performanceId = crypto.randomUUID();
let tutorTurns = 0;

test.beforeAll(async () => {
  provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input: { tools: { function: { name: string } }[] } = JSON.parse(body);
      const names = input.tools.map((tool) => tool.function.name);
      // The Tutor opens with a question, then only explains: the question it went past stays open.
      const tutor = names.includes('ask');
      if (tutor) tutorTurns += 1;
      const name = tutor ? tutorTurns === 1 ? 'ask' : 'explain' : names[0]!;
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Applicare le join', requiredLevel: 3 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
        : name === 'ask' ? { conceptId: 'joins', intent: 'Ragionare', presentation: { message: question }, response: { kind: 'free_text' } }
        : name === 'explain' ? { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Prima ripassiamo le join.' } }
        : name === 'submit_verdict' ? { criteria: [{ id: 'c1', met: true, quote: 'LEFT JOIN' }, { id: 'c2', met: true, quote: 'NULL' }], misconceptions: [], flags: [] }
        : name === 'submit_exercise_draft' ? { item }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Scenario applicativo determinabile.', unresolvedSubstantialIssue: false, item };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'dock', object: 'chat.completion.chunk', created: 1, model: 'dock', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"dock","object":"chat.completion.chunk","created":1,"model":"dock","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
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

test('phone: an unanswered question makes «Chiedi un esercizio» ask first, the fields stay short and the open answer stays on screen above a long statement', async ({ page }) => {
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
  await page.getByLabel('Email').fill('dock-phone@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-dock-phone-password');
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
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL DOCK', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  // The code serves level 3 (the open answer) only after a level-2 pass, seeded before the server's fixed clock.
  await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId: 't1', level: 2, at: new Date('2026-01-02T03:00:00.000Z') });
  await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 3 });
  await expect.poll(async () => {
    const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
    return preparations.some((entry) => entry.status === 'admitted' && entry.itemId === item.itemId) ? 'admitted' : JSON.stringify(preparations.map(({ status, level, failure }) => ({ status, level, failure })));
  }, { timeout: 30_000 }).toBe('admitted');
  await reloadConversation(page);
  const chat = page.getByRole('region', { name: 'Conversazione di studio' });
  // The entry itself, not the streamed text that precedes it: only a delivered question waits for an answer.
  await expect(chat.locator('.tutor-entry[data-author="tutor"]').filter({ hasText: question })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });

  let sends = 0;
  page.on('request', (request) => { if (request.method() === 'POST' && request.url().includes('/commands/send_tutor_message')) sends += 1; });
  const ask = page.getByTestId('tutor-ask-exercise');
  const composer = page.getByLabel('Messaggio al Tutor');
  const confirmation = page.getByRole('alertdialog', { name: 'Il Tutor ti ha fatto una domanda a cui non hai ancora risposto. Vuoi comunque un esercizio?' });
  const answerFirst = confirmation.getByRole('button', { name: 'Rispondi prima', exact: true });

  // The Tutor's last turn is a question: the button asks first and sends nothing; «Rispondi prima» goes to the composer.
  await ask.click();
  await expect(confirmation).toBeVisible();
  await expect(answerFirst).toBeFocused();
  expect(sends).toBe(0);
  await answerFirst.click();
  await expect(confirmation).toHaveCount(0);
  await expect(composer).toBeFocused();
  expect(sends).toBe(0);
  // «Chiedi l’esercizio» sends the request, as the button does without a question.
  await ask.click();
  const sent = page.waitForRequest((request) => request.method() === 'POST' && request.url().includes('/commands/send_tutor_message'));
  await confirmation.getByRole('button', { name: 'Chiedi l’esercizio', exact: true }).click();
  expect((await sent).postDataJSON()).toMatchObject({ text: 'Vorrei fare un esercizio.' });
  await expect(confirmation).toHaveCount(0);
  await expect(chat.getByText('Prima ripassiamo le join.')).toBeVisible();

  // The question the conversation went past is open: Escape closes the confirmation, «Rispondi prima» cites the question for the reply.
  await expect(chat.getByRole('button', { name: `Rispondi alla domanda: ${question}` })).toBeVisible();
  await ask.click();
  await expect(answerFirst).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(confirmation).toHaveCount(0);
  await expect(ask).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(answerFirst).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Domanda a cui rispondi')).toContainText(question);
  await expect(composer).toBeFocused();
  expect(sends).toBe(1);

  // Thirty lines in the composer: it stops at under a third of the screen and scrolls inside.
  await composer.fill(Array.from({ length: 30 }, (_, index) => `Riga ${index + 1}`).join('\n'));
  const composerSize = await composer.evaluate((element) => ({ height: element.getBoundingClientRect().height, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight }));
  expect(composerSize.height).toBeLessThanOrEqual(844 * 0.3);
  expect(composerSize.scrollHeight).toBeGreaterThan(composerSize.clientHeight);
  await composer.fill('');

  // An open exercise with a long statement: at the top of the card the answer is still on screen, in front of the statement.
  await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' });
  const panel = page.getByTestId('exercise-panel');
  const field = panel.getByTestId('exercise-open-answer');
  await expect(field).toBeVisible();
  expect((await panel.boundingBox())!.height).toBeGreaterThan(844);
  await panel.evaluate((element) => element.scrollIntoView({ block: 'start' }));
  await expect(panel.getByRole('heading', { level: 3 })).toBeInViewport();
  const onScreen = async () => {
    const box = (await field.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(844);
    // Nothing covers it: the point at its centre is the field itself.
    expect(await field.evaluate((element) => { const rect = element.getBoundingClientRect(); return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === element; })).toBe(true);
    return box;
  };
  const rest = await onScreen();
  expect(rest.height).toBeLessThanOrEqual(844 * 0.3);
  await expect(panel.getByRole('button', { name: 'Invia', exact: true })).toBeInViewport();
  await expect(panel.getByRole('button', { name: 'Non lo so', exact: true })).toBeInViewport();
  // A long answer scrolls inside the field, which stays short and on screen.
  await field.fill(Array.from({ length: 30 }, (_, index) => `Riga ${index + 1} della risposta`).join('\n'));
  const written = await onScreen();
  expect(written.height).toBeLessThanOrEqual(844 * 0.3);
  expect(await field.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
});
