import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { reloadConversation, tabTo } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { seedStudyPass } from '../../packages/testing/src/index';
import { tutorRequestContext } from '../../packages/testing/src/tutor-requests';

const item = {
  itemId: 'd01-open', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 3, type: 'open_short', estimatedDurationSeconds: 90, version: 1, status: 'draft',
  prompt: 'Stessa media implica stessa dispersione? Spiega come calcoli la varianza e ricava la deviazione standard se la varianza è 64 min².',
  referenceAnswer: 'No. Fai la media degli scarti al quadrato. La radice di 64 min² è 8 min.',
  evaluation: { criteria: [{ id: 'c1', text: 'Distingue media e dispersione' }, { id: 'c2', text: 'Descrive il metodo e ricava la deviazione standard' }] },
};
const known = 'La media non fissa la dispersione';
const calculation = { kind: 'execution', criterionId: 'c2', basis: '√64', step: '7' };
const pending = 'Qual è la media fra 2 e 6?';
const cases = [
  { id: 'principio', answer: 'Stessa media, stessa dispersione.', message: 'Controlla il legame che proponi fra media e dispersione.',
    check: { kind: 'principle', criterionId: 'c1', basis: 'Stessa media', step: 'stessa dispersione' }, expected: 'cerca un controesempio' },
  { id: 'procedura', answer: 'Sommo gli scarti, poi elevo la somma al quadrato.', message: 'Il punto da controllare è quando elevi al quadrato.',
    check: { kind: 'procedure', criterionId: 'c2', basis: 'Sommo gli scarti', step: 'poi elevo la somma al quadrato' }, expected: 'ripercorri i passaggi in ordine' },
  { id: 'esecuzione', answer: `${known}. Varianza 64 min². √64=7`, message: 'Hai distinto la media dalla dispersione. Resta la radice.',
    check: calculation, expected: 'rifai solo questa operazione' },
  { id: 'ignota', answer: '21 min', message: 'Vedo il valore finale, ma non il calcolo.', check: calculation, expected: 'ricostruisci l’ultimo passaggio' },
  { id: 'contestata', answer: '√64=7', message: 'Possiamo tornare su questo esempio.', check: calculation, expected: null },
  { id: 'non-so', answer: '', message: 'Possiamo ripartire dalla definizione di varianza.', check: calculation, expected: null },
  { id: 'guasto', answer: '√64=7', message: 'Ora possiamo rivedere la radice.', check: calculation, expected: 'rifai solo questa operazione' },
  { id: 'sospesa', answer: '√64=7', message: 'Il calcolo della radice va rivisto.', check: calculation, expected: null },
];
let scenario = cases[0]!;
let hold: PromiseWithResolvers<void> | undefined;
let failures = 0;
let returns = 0;
const outage = 'Puoi riprovare la valutazione senza riscrivere la risposta.';
let provider: Server;
let endpoint = '';
const performanceId = crypto.randomUUID();

test.beforeAll(async () => {
  provider = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', async () => {
      const { tools } = JSON.parse(body) as { tools: { function: { name: string } }[] };
      const names = tools.map((tool) => tool.function.name);
      const name = names.includes('explain') ? 'explain' : names[0]!;
      if (name === 'submit_verdict' && failures > 0) {
        failures--;
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'provider failed' } }));
        return;
      }
      const context = name === 'explain' ? tutorRequestContext(body) : undefined;
      const event = context?.evento as { tipo: string } | undefined;
      if (event) { returns++; await hold?.promise; }
      const answering = scenario.id === 'sospesa' && (context?.domandaAperta as { rispostaOra?: boolean } | undefined)?.rispostaOra;
      const question = scenario.id === 'sospesa' && !event && !answering ? pending : undefined;
      const message = answering ? 'La media è corretta.' : !event ? `Partiamo dalla dispersione.${question ? ` ${question}` : ''}` : event.tipo === 'valutazione_non_riuscita' ? outage : scenario.message;
      const met = scenario.answer.startsWith(known);
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'stats', title: 'Dispersione', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't1', conceptId: 'stats', revision: '1', statement: 'Calcolare la dispersione', requiredLevel: 3 }],
        performances: [{ id: performanceId, description: 'Confrontare dati', conceptIds: ['stats'] }] }
        : name === 'explain' ? { conceptId: 'stats', intent: 'Commentare', presentation: { message }, question,
          ...(answering ? { previousAnswer: 'correct' } : { errorCheck: scenario.check }) }
        : name === 'submit_verdict' ? { criteria: [{ id: 'c1', met, quote: met ? known : null }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] }
        : name === 'submit_exercise_draft' ? { item }
        : name === 'submit_solver_feedback' ? { answer: item.referenceAnswer, assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Calcolo determinabile.', unresolvedSubstantialIssue: false, item };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'd01', object: 'chat.completion.chunk', created: 1, model: 'd01', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"d01","object":"chat.completion.chunk","created":1,"model":"d01","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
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
  hold?.resolve();
  provider.closeAllConnections();
  const closed = once(provider, 'close');
  provider.close();
  await closed;
});

test('D01: one optional check for the observed step, never a new grade or a diagnosis of the learner', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
  await page.getByLabel('Email').fill('d01-browser@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('an-d01-browser-password');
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
    return statuses;
  }, endpoint);
  expect(configured).toEqual([201, 201, 201, 201, 201]);
  const cookie = (await page.context().cookies()).map((entry) => `${entry.name}=${entry.value}`).join('; ');
  const client = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
  const invitation = page.getByRole('paragraph').filter({ hasText: 'Se vuoi,' });
  for (const example of cases) await test.step(example.id, async () => {
    scenario = example;
    hold = example.id === 'contestata' ? Promise.withResolvers<void>() : undefined;
    failures = example.id === 'guasto' ? 2 : 0;
    returns = 0;
    const mobile = ['procedura', 'ignota', 'non-so'].includes(example.id);
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 });
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: `Dispersione ${example.id}`, goal: { expectedKnowledge: 'Varianza', expectedCapabilities: 'Confrontare dati' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Confrontare dati' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'stats' });
    await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId: 't1', level: 2, at: new Date('2026-01-02T03:00:00.000Z') });
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 3 });
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return preparations.some((entry) => entry.status === 'admitted' && entry.itemId === item.itemId) ? 'admitted' : JSON.stringify(preparations.map(({ status, level, failure }) => ({ status, level, failure })));
    }, { timeout: 30_000 }).toBe('admitted');
    await page.reload();
    if (mobile) {
      await expect(page.getByRole('region', { name: 'Conversazione di studio' })).toBeVisible();
      await page.getByLabel('Azioni della sessione').getByRole('button', { name: 'Apri il menu' }).click();
    }
    const link = page.getByRole('navigation', { name: 'Navigazione principale' }).getByRole('link', { name: `Dispersione ${example.id}`, exact: true });
    await expect(link).toBeVisible();
    await link.click();
    await expect(page.getByText('Partiamo dalla dispersione.')).toBeVisible();
    await expect(invitation).toHaveCount(0);
    const { refs } = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' });
    const panel = page.getByTestId('exercise-panel');
    await expect(panel.getByRole('heading', { name: item.prompt })).toBeVisible();
    if (!example.answer) await panel.getByTestId('exercise-dont-know').click();
    else {
      const input = panel.getByLabel('Risposta', { exact: true });
      await tabTo(page, input);
      await page.keyboard.insertText(example.answer);
      await page.keyboard.press('Control+Enter');
      await expect(panel.getByTestId('exercise-difficulty')).toBeFocused();
      await expect(invitation).toHaveCount(0);
      await expect(panel.getByText('Risposta di riferimento', { exact: true })).toHaveCount(0);
      const difficulty = panel.getByRole('button', { name: 'Non so dirlo', exact: true });
      await tabTo(page, difficulty);
      await page.keyboard.press('Enter');
    }
    if (example.id === 'guasto') {
      await expect(panel.getByRole('alert')).toContainText('Valutazione non disponibile');
      await expect(page.getByText(outage)).toBeVisible();
      await expect(invitation).toHaveCount(0);
      await panel.getByRole('button', { name: 'Riprova valutazione' }).click();
    }
    const grade = !example.answer ? 'Non risposta: hai scelto «Non lo so»' : example.answer.startsWith(known) ? 'In parte' : 'Errata';
    await expect(panel.getByRole('heading', { name: grade, exact: true })).toBeVisible();
    if (hold) {
      await expect.poll(() => returns).toBe(1);
      await panel.getByTestId('exercise-contest').click();
      await panel.getByTestId('exercise-contest-submit').click();
      await expect(panel.getByTestId('exercise-contested')).toBeVisible();
      hold.resolve();
    }
    await expect(page.getByRole('paragraph').filter({ hasText: example.message })).toBeVisible();
    if (example.expected) await expect(invitation).toContainText(example.expected);
    await expect(invitation).toHaveCount(example.expected ? 1 : 0);
    await expect(panel.getByText(item.referenceAnswer, { exact: true })).not.toBeVisible();
    await panel.getByText('Risposta di riferimento', { exact: true }).click();
    await expect(panel.getByText(item.referenceAnswer, { exact: true })).toBeVisible();
    await reloadConversation(page);
    await expect(page.getByRole('paragraph').filter({ hasText: example.message })).toBeVisible();
    await expect(invitation).toHaveCount(example.expected ? 1 : 0);
    await expect(panel.getByRole('heading', { name: grade, exact: true })).toBeVisible();
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    expect(history.events.filter((event) => event.type === 'exercise_evaluation_completed' && event.data.exerciseId === refs.exerciseId)).toHaveLength(1);
    expect(returns).toBe(example.id === 'guasto' ? 2 : 1);
    if (example.id === 'sospesa') {
      const entries = async () => (await client.getProject(projectId)).conversation!.entries;
      const asked = (await entries()).find((entry) => entry.text.includes(pending));
      expect(asked?.open).toBe(true);
      const answer = 'La media fra 2 e 6 è 4.';
      const input = page.getByLabel('Messaggio al Tutor');
      await input.fill(answer);
      await input.press('Enter');
      await expect(page.getByText('La media è corretta.')).toBeVisible();
      await expect.poll(async () => (await entries()).find((entry) => entry.text === answer)?.replyToEntryId).toBe(asked!.entryId);
      await expect.poll(async () => (await entries()).find((entry) => entry.entryId === asked!.entryId)?.open).toBeUndefined();
    }
  });
});
