import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { Locator } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { openProject } from '../../packages/testing/src/browser';
import { PROBE_RIGHT_ANSWER, probeDraft, probeVerdict } from '../../packages/testing/src/exercises';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
test.describe.configure({ mode: 'serial' });

let provider: Server;
let client: MentatClient;
let projectId = '';
let cookie = '';
let generated = 0;
let performanceId = '';
let contestationCalls = 0;

let mixedLevels = false;
const diagram = {
  type: 'diagram', goal: 'Mostra il verso della LEFT JOIN', source: 'flowchart LR\n  Clienti --> Ordini',
  semanticSummary: 'Clienti a sinistra, ordini a destra.',
};
let withDiagram = false;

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
        { id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: mixedLevels ? 3 : 2 },
        ...(mixedLevels ? [{ id: 'base', conceptId: 'joins', revision: '1', statement: 'Individuare la chiave comune', requiredLevel: 2 }] : []),
        { id: 't2', conceptId: 'subqueries', revision: '1', statement: 'Richiamare una sottoquery', requiredLevel: 2 },
      ], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subqueries'] }] };
      else if (name === 'submit_exercise_draft') {
        generated += 1;
        // A pretest probe (it comes with its concept) is a short open question; any other request a completion.
        output = { item: preparation.concept ? { ...probeDraft(preparation, generated),
          ...(withDiagram ? { prompt: 'Nella LEFT JOIN in figura, quali clienti restano anche senza ordini?', artifacts: [diagram] } : {}) }
          : { itemId: `r09-${preparation.targetId}-${generated}`, knowledgeTarget: preparation.targetId, targetRevision: '1', difficultyBand: preparation.difficultyBand ?? 'intermediate', level: preparation.level,
              estimatedDurationSeconds: 45, version: 1, status: 'draft', memoryMeasurement: 'recall',
              prompt: `Completa il nome della join (${preparation.targetId} ${generated}).`, type: 'completion', ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }] } };
      } else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      // An open answer passes only when it holds PROBE_RIGHT_ANSWER; the other answers of this file are wrong.
      else if (name === 'submit_verdict') output = probeVerdict(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join(''));
      else if (name === 'explain_contestation') {
        contestationCalls += 1;
        output = { message: 'Una LEFT JOIN mantiene anche le righe di sinistra senza corrispondenza.' };
      }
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
  await client.bootstrap({ code: process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!, email: 'r09-browser@example.test', password: 'an-r09-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: true, quality: false, content: false } });
  const credential = await client.saveInstanceCredential({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` });
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  projectId = await approvedProject('SQL R09 browser');
});

/** A project with the two-node roadmap, approved: its pretest is offered. */
async function approvedProject(topic: string): Promise<string> {
  performanceId = crypto.randomUUID();
  const { projectId: id } = await client.createProject({ commandId: newCommandId(), scorePredictions: true, topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
  await expect.poll(async () => (await client.getProject(id)).status).toBe('ready');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(id)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: (await client.getProject(id)).roadmap!.version });
  return id;
}

test.afterAll(async () => {
  if (provider) { const closed = once(provider, 'close'); provider.close(); await closed; }
});

test.beforeEach(async ({ page, baseURL }) => {
  withDiagram = false;
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: baseURL! }]);
  if (!mixedLevels) {
    await page.goto('/');
    await openProject(page, 'SQL R09 browser');
  }
});

/** A wrong answer: an open one to a pretest probe, a completion to a test-out trial. */
async function answerWrong(scope: Locator, question: 'difficulty' | 'confidence' = 'difficulty') {
  const panel = scope.getByTestId('exercise-panel');
  const open = panel.getByTestId('exercise-open-answer');
  const space = panel.getByLabel('Spazio s1');
  await expect(open.or(space)).toBeVisible();
  if (await open.isVisible()) await open.fill('Spariscono.');
  else await space.fill('INNER JOIN');
  if (question === 'confidence') await panel.getByTestId('exercise-confidence').selectOption('cannot_say');
  await panel.getByTestId('exercise-submit').click();
  if (question === 'difficulty') await panel.getByTestId('exercise-difficulty-easy').click();
}

test('the single initial offer can be skipped: the available nodes are listed without a recommendation, and the choice persists', async ({ page }) => {
  const pretest = page.getByRole('region', { name: 'Pretest' });
  // One short question per node with targets: two nodes, two questions at most.
  await expect(pretest.getByText(/Sono al massimo 2 domande brevi/)).toBeVisible();
  await pretest.getByRole('button', { name: 'Salta, scelgo io' }).click();
  await expect(pretest.getByRole('list', { name: 'Nodi disponibili' }).getByRole('button', { name: 'Join' })).toBeVisible();
  await expect(pretest.getByText(/^Proposta:/)).toHaveCount(0);
  await page.reload();
  await expect(pretest.getByRole('button', { name: 'Inizia' })).toHaveCount(0);
  await expect(pretest.getByRole('button', { name: 'Rifai il pretest' })).toBeVisible();
  expect((await client.getProject(projectId)).exercises ?? []).toEqual([]);
});

test('a pretest from the menu shows its counter, ends by itself past a missed foundation, can be stopped mid-way, and another node can be chosen without blame', async ({ page }) => {
  const pretest = page.getByRole('region', { name: 'Pretest' });
  const outcomes = pretest.getByRole('list', { name: 'Esito del pretest' });
  await pretest.getByRole('button', { name: 'Rifai il pretest' }).click();
  await expect(pretest.getByTestId('pretest-counter')).toHaveText('Risposte: 0 su al massimo 2 domande brevi');
  await answerWrong(pretest);
  // A wrong answer on the only foundation leaves nothing above it to ask: the pretest ends by itself.
  await expect(pretest.getByText('Pretest concluso: per ora non ci sono altre domande utili. Risposte: 1 di 2.')).toBeVisible();
  await expect(outcomes).toContainText('Riconoscere le join: da controllare');
  await expect(pretest.getByText(/Il pretest indica il livello di partenza/)).toBeVisible();
  await expect(outcomes).toContainText('Richiamare una sottoquery: materiale non valutato');
  // Stopped mid-way: before any answer, whatever the first step shows.
  await pretest.getByRole('button', { name: 'Rifai il pretest' }).click();
  await expect(pretest.getByTestId('pretest-counter')).toHaveText('Risposte: 0 su al massimo 2 domande brevi');
  await pretest.getByRole('button', { name: 'Interrompi' }).click();
  await expect(pretest.getByText(/^Pretest interrotto\./)).toBeVisible();
  await expect(pretest.getByTestId('pretest-proposal')).toContainText('Join');
  await pretest.getByRole('list', { name: 'Altri nodi' }).getByRole('button', { name: 'Sottoquery' }).click();
  await expect.poll(async () => (await client.getProject(projectId)).pretest?.selectedConceptId).toBe('subqueries');
  await expect(page.getByTestId('study-active-node')).toHaveText('Nodo attivo: Sottoquery');
  const chosen = await client.getProject(projectId);
  expect(chosen.pretest?.proposal?.conceptId).toBe('joins');
  await page.getByTestId(`study-back-${projectId}`).click();
  await expect(pretest.getByRole('status')).not.toContainText(/errore|sbagli/i);
  await page.reload();
  const overview = page.getByTestId(`project-overview-${projectId}`);
  await expect(overview).toContainText('Sottoquery');
  await expect(pretest.getByRole('button', { name: 'Parti da qui' })).toHaveCount(0);
  await overview.getByRole('button', { name: 'Riprendi' }).click();
  await expect(page.getByTestId('study-active-node')).toHaveText('Nodo attivo: Sottoquery');
  expect((await client.getProject(projectId)).focus.activationVersion).toBe(chosen.focus.activationVersion);
});

test('in the pretest «Spiegami di nuovo questo» appears before a third trial, never with a question open, and can be ignored', async ({ page }) => {
  const pretest = page.getByRole('region', { name: 'Pretest' });
  await pretest.getByRole('button', { name: 'Rifai il pretest' }).click();
  await expect(pretest.getByTestId('exercise-panel')).toBeVisible();
  await expect(pretest.getByRole('button', { name: 'Spiegami di nuovo questo' })).toHaveCount(0);
  await answerWrong(pretest);
  // A wrong answer on the only foundation ends the pretest by itself: nothing above it is asked, and its outcome stays readable.
  await expect(pretest.getByText('Pretest concluso: per ora non ci sono altre domande utili. Risposte: 1 di 2.')).toBeVisible();
  await expect(pretest.getByTestId('exercise-panel').getByTestId('exercise-criterion-c1')).toBeVisible();
  await pretest.getByRole('button', { name: 'Rifai il pretest' }).click();
  await expect(pretest.getByRole('button', { name: 'Spiegami di nuovo questo' })).toBeVisible();
  await expect(pretest.getByTestId('exercise-panel')).toHaveCount(0);
  await pretest.getByRole('button', { name: 'Prossima domanda' }).click();
  await expect(pretest.getByTestId('exercise-panel')).toBeVisible();
  await expect(pretest.getByRole('button', { name: 'Spiegami di nuovo questo' })).toHaveCount(0);
  await pretest.getByRole('button', { name: 'Interrompi' }).click();
  await expect(pretest.getByText(/^Pretest interrotto\./)).toBeVisible();
});

test('a node test-out gives real trials without a learning session, and offers «Spiegami di nuovo questo» before the third', async ({ page }) => {
  const sessionsBefore = (await client.getProject(projectId)).focus.sessions.length;
  await page.getByRole('list', { name: 'Nodi della roadmap' }).getByRole('button', { name: /^Sottoquery:/ }).click();
  const testOut = page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('region', { name: 'Test-out del nodo' });
  for (let attempt = 0; attempt < 3; attempt++) {
    await testOut.getByRole('button', { name: 'Test-out del nodo' }).click();
    if (attempt === 2) {
      // Two non-pass outcomes on t2 at L2: the offer comes before the third trial, with no trial open, and can be ignored.
      await expect(testOut.getByRole('button', { name: 'Spiegami di nuovo questo' })).toBeVisible();
      await expect(testOut.getByTestId('exercise-panel')).toHaveCount(0);
      await testOut.getByRole('button', { name: 'Prossima prova' }).click();
    }
    await expect(testOut.getByTestId('exercise-panel')).toBeVisible();
    await expect(testOut.getByRole('button', { name: 'Spiegami di nuovo questo' })).toHaveCount(0);
    await answerWrong(testOut, attempt === 0 ? 'difficulty' : 'confidence');
    await expect(testOut.getByRole('list', { name: 'Prove del test-out' })).toContainText('Richiamare una sottoquery — livello richiesto 2: da riprendere');
    await expect(testOut.getByTestId('exercise-result')).toContainText('LEFT JOIN');
    await expect(testOut.getByText(/^Completa il nome della join/)).toBeVisible();
    await expect(page.getByRole('region', { name: /^Dettaglio del nodo / }).getByTestId('exercise-result')).toHaveCount(1);
  }
  const snapshot = await client.getProject(projectId);
  expect(snapshot.focus.sessions).toHaveLength(sessionsBefore);
  expect(snapshot.exercises!.filter((exercise) => exercise.targetId === 't2').every((exercise) => exercise.sessionId === null)).toBe(true);
});

test('after «Non lo so» the pretest goes on by itself, without «Prossima domanda»: on the only foundation it ends', async ({ page }) => {
  const pretest = page.getByRole('region', { name: 'Pretest' });
  await pretest.getByRole('button', { name: 'Rifai il pretest' }).click();
  const next = pretest.getByRole('button', { name: 'Prossima domanda' });
  const panel = pretest.getByTestId('exercise-panel');
  // Earlier tests left non-pass outcomes: the offer to explain again may come first, and it waits for the learner.
  await expect(panel.or(next)).toBeVisible();
  if (await next.isVisible()) await next.click();
  await expect(panel.getByTestId('exercise-submit')).toBeVisible();
  const conflicts: string[] = [];
  page.on('response', (response) => {
    if (response.status() === 409 && response.url().endsWith('/commands/choose_pretest')) conflicts.push(response.url());
  });
  await panel.getByTestId('exercise-dont-know').click();
  // «Non lo so» on the only foundation: nothing above it is asked, so the pretest ends with no step left to the learner.
  await expect(pretest.getByText('Pretest concluso: per ora non ci sono altre domande utili. Risposte: 1 di 2.')).toBeVisible();
  await expect(next).toHaveCount(0);
  await expect(pretest.getByRole('button', { name: 'Interrompi' })).toHaveCount(0);
  expect(conflicts).toEqual([]);
  await expect(pretest).not.toContainText('Il pretest non è disponibile');
});

test('D07: report just one missing request without a comment, then reopen it', async ({ page }) => {
  withDiagram = true;
  const id = await approvedProject('SQL D07 criterio');
  // The page is already open: only a reload lists a project made elsewhere.
  await page.goto(`/#project-${id}`);
  await page.reload();
  const pretest = page.getByRole('region', { name: 'Pretest' });
  await pretest.getByRole('button', { name: 'Inizia' }).click();
  await expect(pretest.getByRole('img', { name: diagram.semanticSummary })).toBeVisible();
  await answerWrong(pretest);
  const panel = pretest.getByTestId('exercise-panel');
  await panel.getByTestId('exercise-contest').click();
  const form = panel.getByTestId('exercise-contest-form');
  await expect(form.getByText('Nella LEFT JOIN in figura, quali clienti restano anche senza ordini?')).toBeVisible();
  await expect(form.getByRole('img', { name: diagram.semanticSummary })).toBeVisible();
  const request = form.getByRole('checkbox', { name: 'Nomina i NULL' });
  await request.check();
  await panel.getByTestId('exercise-contest-reason').fill('Da scartare');
  await panel.getByTestId('exercise-contest-cancel').click();
  await panel.getByTestId('exercise-contest').click();
  await expect(request).not.toBeChecked();
  await expect(panel.getByTestId('exercise-contest-reason')).toHaveValue('');
  const before = contestationCalls;
  await request.press('Space');
  await panel.getByTestId('exercise-contest-submit').click();
  await expect(panel.getByTestId('exercise-contested')).toContainText('non conta nelle stime');
  await page.reload();
  await expect(panel.getByTestId('exercise-criterion-c2')).toContainText('Segnalato come non richiesto');
  await expect(panel.getByTestId('exercise-criterion-c2')).not.toContainText('Non soddisfatto');
  await expect(panel.getByTestId('exercise-criterion-c1')).toContainText('Non soddisfatto');
  await expect(panel.getByTestId('exercise-contest-reply')).toHaveCount(0);
  expect(contestationCalls).toBe(before);
  expect((await client.getProject(id)).focus.activeSessionId).toBeFalsy();
});

test('a disputed pretest answer gets a reply without opening study or counting as a second miss', async ({ page }) => {
  const id = await approvedProject('SQL R09 dubbio');
  await page.goto(`/#project-${id}`);
  await page.reload();
  const pretest = page.getByRole('region', { name: 'Pretest' });
  await pretest.getByRole('button', { name: 'Inizia' }).click();
  await answerWrong(pretest);
  await expect(pretest.getByText(/^Pretest concluso/)).toBeVisible();
  const panel = pretest.getByTestId('exercise-panel');
  await panel.getByTestId('exercise-contest').click();
  const reason = panel.getByTestId('exercise-contest-reason');
  await expect(reason).toHaveAccessibleDescription(/servizio del Tutor.*domanda.*risposta.*valutazione.*soluzione/);
  await reason.fill('Le righe non spariscono?');
  await reason.press('Tab');
  await expect(panel.getByTestId('exercise-contest-submit')).toBeFocused();
  await page.keyboard.press('Enter');
  const reply = panel.getByTestId('exercise-contest-reply');
  await expect(reply).toContainText('Una LEFT JOIN mantiene anche le righe di sinistra senza corrispondenza.');
  await page.reload();
  await expect(reply).toContainText('Le righe non spariscono?');
  await expect(reply).toContainText('Una LEFT JOIN mantiene anche le righe di sinistra senza corrispondenza.');
  await expect(panel.getByTestId('exercise-contested')).toContainText('non conta nelle stime');
  expect((await client.getProject(id)).focus.activeSessionId).toBeFalsy();
  expect(contestationCalls).toBe(1);

  // Only one miss is active after a second wrong answer, so the third trial opens directly.
  await pretest.getByRole('button', { name: 'Rifai il pretest' }).click();
  await answerWrong(pretest);
  await expect(pretest.getByText(/^Pretest concluso/)).toBeVisible();
  await pretest.getByRole('button', { name: 'Rifai il pretest' }).click();
  await expect(panel.getByTestId('exercise-open-answer')).toBeVisible();
  await expect(pretest.getByRole('button', { name: 'Spiegami di nuovo questo' })).toHaveCount(0);
  await pretest.getByRole('button', { name: 'Interrompi' }).click();
  await pretest.getByRole('list', { name: 'Altri nodi' }).getByRole('button', { name: 'Sottoquery' }).click();
  await expect.poll(async () => (await client.getProject(id)).pretest?.selectedConceptId).toBe('subqueries');
  const selected = await client.getProject(id);
  expect(selected.focus.activeSessionId).toBeTruthy();
  // The chosen node opens its study by itself; the doubts are on the project page.
  await page.getByTestId(`study-back-${id}`).click();
  await page.getByTestId('contestation-history').getByRole('button').press('Enter');
  const past = page.getByRole('dialog', { name: 'Vista della roadmap' });
  await expect(past.getByTestId('exercise-contest-reply')).toContainText('Le righe non spariscono?');
  await expect(past.getByRole('button', { name: 'Torna alla conversazione' })).toHaveCount(0);
  const after = await client.getProject(id);
  expect(after.focus.activeSessionId).toBe(selected.focus.activeSessionId);
  expect(after.focus.activationVersion).toBe(selected.focus.activationVersion);
  expect(contestationCalls).toBe(1);
});

// A fresh project: in the shared one earlier tests left failed answers on t1, and a direct failure keeps «Join» to check.
for (const entry of ['map', 'overview']) test(`a passed probe opens the dependent node «con riserva» from the ${entry}, and its prerequisite is still not learned`, async ({ page }) => {
  const topic = `SQL R09 sonda superata ${entry}`;
  const passedId = await approvedProject(topic);
  await page.goto('/');
  const href = await page.getByTestId(`home-project-${passedId}`).getAttribute('href');
  await page.goto(new URL(href!.replace(/:studio$/, ''), page.url()).toString());
  await expect(page.locator('[data-testid^="project-workspace-"]')).toBeVisible();
  const pretest = page.getByRole('region', { name: 'Pretest' });
  await pretest.getByRole('button', { name: 'Inizia' }).click();
  const panel = pretest.getByTestId('exercise-panel');
  await panel.getByTestId('exercise-open-answer').fill(PROBE_RIGHT_ANSWER);
  await panel.getByTestId('exercise-submit').click();
  await panel.getByTestId('exercise-difficulty-easy').click();
  // The pass orients «Join»: the pretest goes on to «Sottoquery», and the learner stops it there.
  await expect.poll(async () => (await client.getProject(passedId)).pretest?.classifications.t1).toBe('verified_l2');
  await pretest.getByRole('button', { name: 'Interrompi' }).click();
  await expect(pretest.getByRole('list', { name: 'Esito del pretest' })).toContainText('Riconoscere le join: verificato a livello 2');
  await expect(page.getByRole('list', { name: 'Nodi della roadmap' }).getByRole('button', { name: 'Sottoquery: con riserva' })).toBeVisible();
  const snapshot = await client.getProject(passedId);
  const learning = snapshot.learning as { projections: { targets: { targetId: string; progress: string }[]; availability: { conceptId: string; availability: string; prerequisites: { reason: string }[] }[] } };
  // The reserve comes from the pretest's orientation, not from the learner's earlier choice; the passed probe made nothing learned.
  expect(learning.projections.availability.find(({ conceptId }) => conceptId === 'subqueries')).toMatchObject({ availability: 'available_relaxed', prerequisites: [{ reason: 'pretest' }] });
  expect(learning.projections.targets.find(({ targetId }) => targetId === 't1')?.progress).not.toBe('learned');
  // The learner opens «Sottoquery» the normal way: the access recorded for it rests on the pretest, in relaxed mode.
  const overview = page.getByTestId(`project-overview-${passedId}`);
  await expect(pretest.getByTestId('pretest-proposal')).toContainText('Sottoquery');
  await expect(overview).toContainText('Sottoquery');
  await page.reload();
  await expect(overview).toContainText('Sottoquery');
  await expect(page.getByTestId('roadmap-map-node-subqueries')).toHaveAttribute('aria-pressed', 'true');
  if (entry === 'overview') {
    await overview.getByRole('button', { name: 'Studia ora' }).click();
  } else {
    await page.getByRole('list', { name: 'Nodi della roadmap' }).getByRole('button', { name: 'Sottoquery: con riserva' }).click();
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
  }
  await expect(page.getByTestId('study-active-node')).toHaveText('Nodo attivo: Sottoquery');
  await expect.poll(async () => (await client.getProject(passedId)).focus.access.filter(({ conceptId }) => conceptId === 'subqueries')
    .map(({ mode, reasons }) => ({ mode, reasons: reasons.map(({ prerequisiteId, reason }) => ({ prerequisiteId, reason })) })), { timeout: 30_000 })
    .toEqual([{ mode: 'relaxed', reasons: [{ prerequisiteId: 'joins', reason: 'pretest' }] }]);
});

test.describe('a second probe on the basics', () => {
  test.beforeAll(() => { mixedLevels = true; });
  for (const width of [1280, 390]) test(`at ${width}px a correct follow-up orients only the base after reload`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const topic = `SQL R09 basi ${width}`;
    const id = await approvedProject(topic);
    await page.goto('/');
    const href = await page.locator('[data-testid^="home-project-"]').filter({ hasText: topic }).getAttribute('href');
    await page.goto(new URL(href!.replace(/:studio$/, ''), page.url()).toString());
    const pretest = page.getByRole('region', { name: 'Pretest' });
    await pretest.getByRole('button', { name: 'Inizia' }).click();
    await answerWrong(pretest);
    await expect.poll(async () => (await client.getProject(id)).pretest?.classifications.t1).toBe('needs_check');
    await pretest.getByRole('button', { name: 'Prossima domanda' }).click();
    await expect.poll(async () => (await client.getProject(id)).exercises?.at(-1)?.targetId).toBe('base');
    await page.reload();
    const panel = pretest.getByTestId('exercise-panel');
    await panel.getByTestId('exercise-open-answer').fill(PROBE_RIGHT_ANSWER);
    await panel.getByTestId('exercise-submit').click();
    await panel.getByTestId('exercise-difficulty-easy').click();
    await expect.poll(async () => (await client.getProject(id)).pretest?.status).toBe('concluded');
    await expect(pretest.getByTestId('pretest-proposal')).toContainText('Riconoscere le join');
    await expect(pretest.getByRole('button', { name: 'Parti da qui' })).toBeVisible();
    await expect(pretest.getByRole('list', { name: 'Esito del pretest' })).toContainText('Individuare la chiave comune: verificato a livello 2');
    await expect(pretest.getByRole('listitem').filter({ hasText: 'Individuare la chiave comune' })).toContainText('solo questo obiettivo');
    const result = await client.getProject(id);
    expect(result.coveredTargets).toEqual(['base']);
    expect(result.pretest?.classifications).toEqual({ t1: 'needs_check', base: 'verified_l2' });
    const learning = result.learning as { projections: { targets: { progress: string }[]; availability: { conceptId: string; availability: string }[] } };
    expect(learning.projections.targets.some(({ progress }) => progress === 'learned')).toBe(false);
    expect(learning.projections.availability.find(({ conceptId }) => conceptId === 'subqueries')?.availability).toBe('locked');

    // Revoke the only support for the base. Keep the primary gap, not the former verification of the base.
    await panel.getByTestId('exercise-contest').click();
    await panel.getByTestId('exercise-contest-submit').click();
    await expect(panel.getByTestId('exercise-contested')).toBeVisible();
    await page.reload();
    await expect(pretest.getByRole('list', { name: 'Esito del pretest' })).toContainText('Individuare la chiave comune: non valutato');
    await expect(pretest).not.toContainText('solo questo obiettivo');
    await expect(pretest.getByTestId('pretest-proposal')).toContainText('Riconoscere le join');
    expect((await client.getProject(id)).coveredTargets ?? []).toEqual([]);
  });
});
