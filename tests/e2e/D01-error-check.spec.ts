import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import type { Page } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { reloadConversation, tabTo } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { administeredExerciseId, seedStudyPass, tutorTurnDone } from '../../packages/testing/src/index';
import { tutorRequestContext } from '../../packages/testing/src/tutor-requests';

const item = {
  itemId: 'd01-open', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 3, type: 'open_short', estimatedDurationSeconds: 90, version: 1, status: 'draft',
  prompt: 'Stessa media implica stessa dispersione? Spiega come calcoli la varianza e ricava la deviazione standard se la varianza è 64 min².',
  referenceAnswer: 'No. Fai la media degli scarti al quadrato. La radice di 64 min² è 8 min.',
  evaluation: { criteria: [{ id: 'c1', text: 'Distingue media e dispersione' }, { id: 'c2', text: 'Descrive il metodo e ricava la deviazione standard' }] },
};
const report = {
  ...item, itemId: 'd02-report', prompt: 'La varianza è 144 min². Calcola la deviazione standard e scrivi il valore da riportare in minuti.',
  referenceAnswer: 'La radice di 144 è 12. Il valore da riportare è 12 min.',
  evaluation: { criteria: [{ id: 'c1', text: 'Ricava la radice' }, { id: 'c2', text: 'Riporta in minuti il valore corretto della deviazione standard' }] },
};
const relation = {
  ...item, itemId: 'd02-relation', prompt: 'A ha scarto 4, B ha scarto 8. Confronta la dispersione e formula una conclusione.',
  referenceAnswer: 'B è più disperso di A, perché 8 è maggiore di 4.',
  evaluation: { criteria: [{ id: 'c1', text: 'Confronta i gruppi' }, { id: 'c2', text: 'Conclude in modo coerente' }] },
};
const exact = {
  itemId: 'd02-exact', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
  level: 2, type: 'completion', estimatedDurationSeconds: 30, version: 1, status: 'draft', ordered: true,
  prompt: 'Completa il nome della radice della varianza. ___ standard.',
  spaces: [{ id: 's1', acceptedAnswers: ['deviazione'], measurement: 'recall' }],
};
const interval = {
  ...item, itemId: 'd04-interval', prompt: 'Un intervallo di confidenza frequentista al 95% va da 8 a 12 minuti. Indica centro, significato del 95% e unità.',
  referenceAnswer: 'Il centro è 10 minuti. Ripetendo il campionamento, circa il 95% degli intervalli così costruiti contiene il parametro.',
  evaluation: { criteria: [{ id: 'c1', text: 'Indica il centro' }, { id: 'c2', text: 'Interpreta il 95%' }, { id: 'c3', text: 'Specifica l’unità' }] },
};
const estimate = { item: interval, answer: 'Il centro è 10. Sono minuti.', first: 'Il centro è 10', third: 'Sono minuti',
  message: 'Centro e unità sono corretti. Per il 95% immagina di ripetere il campionamento, ogni volta con un nuovo intervallo.' };
const spread = { ...interval, itemId: 'd04-two', prompt: `${interval.prompt} Calcola anche l’ampiezza.`,
  referenceAnswer: `${interval.referenceAnswer} L’ampiezza è 4 minuti.`,
  evaluation: { criteria: [...interval.evaluation.criteria, { id: 'c4', text: 'Calcola l’ampiezza' }] } };
const roots = {
  ...item, itemId: 'd05-roots', prompt: 'La varianza è 9 min². Calcola la deviazione standard. Mostra il calcolo e il risultato in minuti.',
  referenceAnswer: '√9 = 3. La deviazione standard è 3 minuti.',
  evaluation: { criteria: [{ id: 'c1', text: 'Calcola la radice di 9' }, { id: 'c2', text: 'Scrive il risultato in minuti' }] },
};
const withMeaning = {
  ...roots, itemId: 'd05-meaning', prompt: `${roots.prompt} Distingui la varianza dalla deviazione standard.`,
  referenceAnswer: `${roots.referenceAnswer} La varianza è espressa in minuti quadrati.`,
  evaluation: { criteria: [roots.evaluation.criteria[0]!, { id: 'c2', text: 'Distingue le due misure e le loro unità' }] },
};
const wrongName = { text: 'calls the standard deviation the variance', quote: '3 minuti è la varianza', criterionId: null };
const distinction = 'I 3 minuti indicano la deviazione standard. La varianza è 9 min² perché usa gli scarti al quadrato.';
const answered = { item: roots, first: '√9 = 3', second: '3 minuti', answer: `√9 = 3. Ottengo 3 minuti. ${wrongName.quote}.` };
const separate = { ...answered, message: 'Calcolo e unità sono corretti.', expected: null, misconceptions: [wrongName], corrections: [distinction] };
const compared = { kind: 'comparison', criterionId: 'c2', basis: '√144=12', step: 'quindi scrivo 21 min nel report' };
const values = { item: report, answer: '√144=12, quindi scrivo 21 min nel report', first: '√144=12', check: compared };
const subjects = { item: relation, answer: 'B è più disperso di A, quindi scrivo che A è più disperso di B', first: 'B è più disperso di A',
  check: { kind: 'comparison', criterionId: 'c2', basis: 'B è più disperso di A', step: 'A è più disperso di B' } };
const gap = { item: exact, check: { kind: 'unknown' } };
const known = 'La media non fissa la dispersione';
const calculation = { kind: 'execution', criterionId: 'c2', basis: '√64', step: '7' };
const pending = 'Qual è la media fra 2 e 6?';
const cases: {
  id: string; answer: string; message: string; expected: string | null; check?: { kind: string; basis?: string; step?: string; criterionId?: string };
  item?: typeof item | typeof exact; first?: string; second?: string; third?: string;
  misconceptions?: { text: string; quote: string; criterionId: string | null }[];
  corrections?: string[];
}[] = [
  { id: 'principio', answer: 'Stessa media, stessa dispersione.', message: 'Controlla il legame che proponi fra media e dispersione.',
    check: { kind: 'principle', criterionId: 'c1', basis: 'Stessa media', step: 'stessa dispersione' }, expected: 'cerca un controesempio' },
  { id: 'procedura', answer: 'Sommo gli scarti, poi elevo la somma al quadrato.', message: 'Il punto da controllare è quando elevi al quadrato.',
    check: { kind: 'procedure', criterionId: 'c2', basis: 'Sommo gli scarti', step: 'poi elevo la somma al quadrato' }, expected: 'ripercorri i passaggi in ordine' },
  { id: 'esecuzione', answer: `${known}. Varianza 64 min². √64=7`, message: 'Hai distinto la media dalla dispersione. Resta la radice.',
    check: calculation, expected: 'rifai solo questa operazione' },
  { id: 'ignota', answer: '21 min', message: 'Vedo il valore finale, ma non il calcolo.', check: calculation, expected: 'ricostruisci l’ultimo passaggio' },
  { id: 'contestata', answer: '√64=7', message: 'Possiamo tornare su questo esempio.', check: calculation, expected: null },
  { id: 'non-so', answer: '', message: 'Parti da 64 min². La deviazione standard è la radice della varianza.', expected: 'parti dalla consegna' },
  { ...estimate, id: 'intervallo', expected: 'completa solo il punto' },
  { ...estimate, item: spread, id: 'due-punti', answer: `${estimate.answer} L’ampiezza è 6.`,
    check: { kind: 'execution', criterionId: 'c4', basis: 'Sono minuti', step: 'L’ampiezza è 6' }, expected: 'completa solo il punto' },
  { ...estimate, id: 'contestata-95', expected: null },
  { id: 'sospesa-non-so', answer: '', message: 'Ripartiamo dal valore dato per la varianza.', check: calculation, expected: null },
  { id: 'guasto', answer: '√64=7', message: 'Ora possiamo rivedere la radice.', check: calculation, expected: 'rifai solo questa operazione' },
  { id: 'sospesa', answer: '√64=7', message: 'Il calcolo della radice va rivisto.', check: calculation, expected: null },
  { ...values, id: 'cifre', message: 'Il calcolo della radice e il valore nel report non coincidono.', expected: 'confronta le cifre' },
  { ...subjects, id: 'ruoli', message: 'Il confronto iniziale e la conclusione indicano gruppi diversi.', expected: 'confronta i ruoli' },
  { id: 'cifre-prosa', item: report, answer: 'La radice vale 12 min; quindi nel report annoto 21 min.', first: 'La radice vale 12 min',
    check: { ...compared, basis: 'La radice vale 12 min', step: 'quindi nel report annoto 21 min.' },
    message: 'Controlla se hai riportato il valore che hai ricavato.', expected: 'confronta le cifre' },
  { ...subjects, id: 'ruoli-prosa', answer: 'Nel campione B è più disperso di A, quindi A è più disperso di B e segno A.',
    check: { ...subjects.check, step: 'quindi A è più disperso di B e segno A.' },
    message: 'Verifica quale gruppo indichi nella conclusione.', expected: 'confronta i ruoli' },
  { ...values, id: 'citazione', check: { ...compared, basis: '√144=11' }, message: 'Resta da verificare il dato nel report.', expected: 'completa solo il punto' },
  { id: 'unita', item: report, answer: '12 minuti, quindi 21 secondi', message: 'La consegna chiede il risultato in minuti.',
    check: { ...compared, basis: '12 minuti', step: 'quindi 21 secondi' }, expected: 'ricostruisci l’ultimo passaggio' },
  { id: 'grafia', item: report, answer: '√144=12, la deviazioene standard è 12 min.', first: '√144=12', second: 'la deviazioene standard è 12 min',
    message: 'Il valore che riporti in minuti coincide con la radice.', check: compared, expected: null },
  { ...gap, id: 'esatta', answer: 'deviazioene', message: 'La parola non corrisponde alla forma richiesta.', expected: 'risposte ammesse per ogni spazio' },
  { ...gap, id: 'normalizzata', answer: '  DÉVIAZIONE  ', message: 'Hai completato il nome della misura.', expected: null },
  { ...values, id: 'contestata-cifre', message: 'Possiamo lasciare da parte questa valutazione.', expected: null },
  { ...subjects, id: 'sospesa-ruoli', message: 'Resta da controllare il confronto finale.', expected: null },
  { ...separate, id: 'nome' },
  { ...separate, id: 'sospesa-nome' },
  { ...separate, id: 'contestata-nome' },
  { ...separate, id: 'ripresa-nome' },
  { ...separate, id: 'metodo', first: undefined, answer: `Ottengo 3 minuti. ${wrongName.quote}.`,
    message: 'Il risultato ha l’unità giusta. Mostra come sei passato da 9 a 3.', expected: 'completa solo il punto' },
  { ...answered, id: 'distinzione', item: withMeaning, second: undefined, message: distinction,
    misconceptions: [{ ...wrongName, criterionId: 'c2' }], expected: 'completa solo il punto' },
  { ...answered, id: 'negazione', answer: '√9 = 3. Ottengo 3 minuti. Non è la varianza.', message: 'Hai calcolato la deviazione standard.', expected: null },
  { ...separate, id: 'due-errori', answer: `${answered.answer} La varianza può essere negativa.`,
    misconceptions: [wrongName, { text: 'allows negative variance', quote: 'La varianza può essere negativa', criterionId: null }],
    corrections: [distinction, 'La varianza non può essere negativa perché è una media di quadrati.'] },
];
let scenario = cases[0]!;
let hold: PromiseWithResolvers<void> | undefined;
let failures = 0;
let returns = 0;
let reviews = 0;
let guidance: unknown;
let lastErrors: unknown;
let rejectComment = false;
const queuedQuestion = 'Spiegami anche l’unità.';
const unitExplanation = 'La deviazione standard usa la stessa unità dei dati.';
const outage = 'Puoi riprovare la valutazione senza riscrivere la risposta.';
let provider: Server;
let page: Page;
let client: MentatClient;
const performanceId = crypto.randomUUID();

test.describe.configure({ mode: 'serial' });
test.beforeAll(async ({ browser }) => {
  provider = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', async () => {
      const { tools } = JSON.parse(body) as { tools: { function: { name: string } }[] };
      const names = tools.map((tool) => tool.function.name);
      const name = names.includes('explain') ? 'explain' : names[0]!;
      if (name === 'submit_verdict') reviews++;
      if (name === 'submit_verdict' && failures > 0) {
        failures--;
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'provider failed' } }));
        return;
      }
      const context = name === 'explain' ? tutorRequestContext(body) : undefined;
      const event = context?.evento as { tipo: string; guida?: unknown } | undefined;
      if (event && scenario.id === 'd11') lastErrors = (context?.node as { recentErrors: unknown }).recentErrors;
      if (event) {
        returns++;
        guidance = event.guida;
        await hold?.promise;
        if (rejectComment) {
          rejectComment = false;
          response.writeHead(401, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'credential rejected' } }));
          return;
        }
      }
      const conversation = context?.conversation as { entries: { author: string; text: string }[] } | undefined;
      const followUp = !event && conversation?.entries.some((entry) => entry.author === 'learner' && entry.text === queuedQuestion);
      const answering = scenario.id.startsWith('sospesa') && (context?.domandaAperta as { rispostaOra?: boolean } | undefined)?.rispostaOra;
      const question = scenario.id.startsWith('sospesa') && !event && !answering ? pending : undefined;
      const message = followUp ? unitExplanation : answering ? 'La media è corretta.' : !event ? `Partiamo dalla dispersione.${question ? ` ${question}` : ''}` : event.tipo === 'valutazione_non_riuscita' ? outage : scenario.message;
      const first = scenario.first ?? (scenario.answer.startsWith(known) ? known : null);
      const draft = scenario.item ?? item;
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'stats', title: 'Dispersione', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't1', conceptId: 'stats', revision: '1', statement: 'Calcolare la dispersione', requiredLevel: 3 }],
        performances: [{ id: performanceId, description: 'Confrontare dati', conceptIds: ['stats'] }] }
        : name === 'explain' ? { conceptId: 'stats', intent: 'Commentare', presentation: { message }, question,
          outsideCorrections: event?.tipo === 'esito_esercizio' ? scenario.corrections : undefined,
          ...(answering ? { previousAnswer: 'correct' } : { errorCheck: scenario.check }) }
        : name === 'submit_verdict' ? { criteria: [
          ...(draft === spread ? [{ id: 'c4', met: false, quote: null }] : []),
          ...(scenario.third ? [{ id: 'c3', met: true, quote: scenario.third }] : []),
          { id: 'c2', met: !!scenario.second, quote: scenario.second ?? null }, { id: 'c1', met: !!first, quote: first },
        ], flags: [], misconceptions: scenario.id === 'ripresa-nome' && reviews <= 2
          ? [{ ...wrongName, quote: 'Citazione mai scritta' }] : scenario.misconceptions ?? [] }
        : name === 'submit_exercise_draft' ? { item: draft }
        : name === 'submit_solver_feedback' ? { answer: 'referenceAnswer' in draft ? draft.referenceAnswer : 'deviazione', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Calcolo determinabile.', unresolvedSubstantialIssue: false, item: draft };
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
  const endpoint = `http://127.0.0.1:${address.port}/v1`;
  page = await browser.newPage();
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
  client = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
});

test.afterAll(async () => {
  hold?.resolve();
  await page?.close();
  provider.closeAllConnections();
  const closed = once(provider, 'close');
  provider.close();
  await closed;
});

for (const example of cases) {
  test(`${example.item === roots || example.item === withMeaning ? 'D05' : 'D01/D02/D04'}: ${example.id} keeps the exercise grade and the intended reply`, async () => {
    const invitation = page.getByRole('paragraph').filter({ hasText: 'Se vuoi,' });
    scenario = example;
    hold = example.id.startsWith('contestata') ? Promise.withResolvers<void>() : undefined;
    failures = example.id === 'guasto' ? 2 : 0;
    returns = 0;
    reviews = 0;
    guidance = undefined;
    const draft = example.item ?? item;
    const closed = 'spaces' in draft;
    const mobile = ['procedura', 'ignota', 'non-so', 'cifre', 'cifre-prosa', 'esatta', 'sospesa-ruoli', 'intervallo', 'contestata-95', 'nome', 'metodo', 'sospesa-nome', 'due-errori'].includes(example.id);
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 });
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: `Dispersione ${example.id}`, goal: { expectedKnowledge: 'Varianza', expectedCapabilities: 'Confrontare dati' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Confrontare dati' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'stats' });
    await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId: 't1', level: closed ? 1 : 2, at: new Date('2026-01-02T03:00:00.000Z') });
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: closed ? 2 : 3 });
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return preparations.some((entry) => entry.status === 'admitted' && entry.itemId === draft.itemId) ? 'admitted' : JSON.stringify(preparations.map(({ status, level, failure }) => ({ status, level, failure })));
    }, { timeout: 30_000 }).toBe('admitted');
    await page.goto('/');
    const link = page.getByTestId(`home-project-${projectId}`);
    await expect(link).toBeVisible();
    await link.click();
    await expect(page.getByText('Partiamo dalla dispersione.')).toBeVisible();
    await expect(invitation).toHaveCount(0);
    const { refs } = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' });
    const panel = page.getByTestId('exercise-panel');
    await expect(panel.getByRole('heading', { name: draft.prompt })).toBeVisible();
    const notices = panel.getByRole('paragraph').filter({ hasText: 'Da correggere, senza effetto sul voto' });
    const separation = page.getByText('A parte, senza effetto sul voto.', { exact: true });
    async function checkCorrections() {
      const reasons = example.corrections ?? [];
      await expect(separation).toHaveCount(!hold && reasons.length ? 1 : 0);
      for (const reason of reasons) {
        await expect(page.getByRole('paragraph').filter({ hasText: reason })).toHaveCount(hold ? 0 : 1);
      }
    }
    await expect(notices).toHaveCount(0);
    if (!example.answer) {
      await tabTo(page, panel.getByTestId('exercise-dont-know'));
      await page.keyboard.press('Enter');
    } else {
      const input = panel.getByLabel(closed ? 'Spazio s1' : 'Risposta', { exact: true });
      await tabTo(page, input);
      await page.keyboard.insertText(example.answer);
      await page.keyboard.press('Control+Enter');
      await expect(panel.getByTestId('exercise-difficulty')).toBeFocused();
      await expect(notices).toHaveCount(0);
      await expect(invitation).toHaveCount(0);
      await expect(panel.getByText('Risposta di riferimento', { exact: true })).toHaveCount(0);
      const difficulty = panel.getByRole('button', { name: 'Non so dirlo', exact: true });
      await tabTo(page, difficulty);
      await page.keyboard.press('Enter');
    }
    const retry = example.id === 'guasto' || example.id === 'ripresa-nome';
    if (retry) {
      await expect(panel.getByRole('alert')).toContainText('Valutazione non disponibile');
      await expect(page.getByText(outage)).toBeVisible();
      await expect(notices).toHaveCount(0);
      await expect(separation).toHaveCount(0);
      await expect(invitation).toHaveCount(0);
      await panel.getByRole('button', { name: 'Riprova valutazione' }).click();
    }
    const grade = !example.answer ? 'Non risposta: hai scelto «Non lo so»'
      : (example.second && (example.first || example.answer.startsWith(known))) || example.id === 'normalizzata' ? 'Corretta'
      : example.first || example.second || example.answer.startsWith(known) ? 'In parte' : 'Errata';
    await expect(panel.getByRole('heading', { name: grade, exact: true })).toBeVisible();
    const quotes = (example.misconceptions ?? []).filter(({ criterionId }) => criterionId === null).map(({ quote }) => quote);
    await expect(notices).toHaveCount(quotes.length);
    if (quotes.length) await expect(notices.locator('bdi')).toHaveText(quotes);
    if (example.id === 'metodo') await expect(panel.getByTestId('exercise-criterion-c1')).toContainText('Da rivedere');
    if (example.id === 'distinzione') await expect(panel.getByTestId('exercise-criterion-c2')).toContainText('Da rivedere');
    const mark = panel.getByText('Da rivedere', { exact: true });
    if (example.third) {
      await expect(mark).toHaveCount(1);
      await expect(panel.getByTestId('exercise-criterion-c2')).toContainText('Da rivedere');
      await expect(panel.getByTestId('exercise-criterion-c3')).toContainText('Sono minuti');
    }
    if (hold) {
      await expect.poll(() => returns).toBe(1);
      await panel.getByTestId('exercise-contest').click();
      await panel.getByTestId('exercise-contest-submit').click();
      await expect(panel.getByTestId('exercise-contested')).toBeVisible();
      await expect(mark).toHaveCount(0);
      await expect(notices).toHaveCount(0);
      hold.resolve();
    }
    const published = hold ? 'Hai contestato la valutazione. Lascio da parte questo risultato.' : example.message;
    await expect(page.getByRole('paragraph').filter({ hasText: published })).toBeVisible();
    if (hold) await expect(page.getByText(example.message, { exact: false })).toHaveCount(0);
    await checkCorrections();
    if (example.id === 'ripresa-nome') expect(reviews).toBe(3);
    if (example.expected) await expect(invitation).toContainText(example.expected);
    await expect(invitation).toHaveCount(example.expected ? 1 : 0);
    if (example.third) expect(guidance).toEqual({ kind: 'criterion', criterionId: 'c2' });
    if (!example.answer) {
      expect(guidance).toEqual({ kind: 'start' });
      expect(reviews).toBe(0);
      await expect(mark).toHaveCount(0);
      await expect(panel.getByRole('list', { name: 'Criteri di valutazione' })).toHaveCount(0);
    }
    if (closed) {
      const result = panel.getByTestId('exercise-result-s1');
      await expect(result.getByRole('cell')).toHaveText([example.answer.trim(), 'deviazione']);
      if (example.id === 'esatta') {
        const table = panel.getByRole('table', { name: 'Risposte e soluzioni per elemento' });
        await expect(table.getByRole('columnheader', { name: 'Soluzione' })).toBeVisible();
        await page.evaluate(async () => { await document.fonts.ready; });
        for (const width of [320, 390]) {
          await page.setViewportSize({ width, height: 844 });
          for (const word of ['Soluzione', example.answer, 'deviazione']) {
            const lines = await table.getByText(word, { exact: true }).evaluate((element) => {
              const range = document.createRange();
              range.selectNodeContents(element);
              return new Set(Array.from(range.getClientRects(), (rect) => Math.round(rect.top))).size;
            });
            expect(lines, `${word}, ${width}px`).toBe(1);
          }
        }
      }
      expect(reviews).toBe(0);
    } else {
      await expect(panel.getByText(draft.referenceAnswer, { exact: true })).not.toBeVisible();
      await panel.getByText('Risposta di riferimento', { exact: true }).click();
      await expect(panel.getByText(draft.referenceAnswer, { exact: true })).toBeVisible();
    }
    await reloadConversation(page);
    await expect(page.getByRole('paragraph').filter({ hasText: published })).toBeVisible();
    await expect(invitation).toHaveCount(example.expected ? 1 : 0);
    if (example.expected) await expect(invitation).toContainText(example.expected);
    await expect(panel.getByRole('heading', { name: grade, exact: true })).toBeVisible();
    if (example.third) await expect(mark).toHaveCount(hold ? 0 : 1);
    await expect(notices).toHaveCount(hold ? 0 : quotes.length);
    await checkCorrections();
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    expect(history.events.filter((event) => event.type === 'exercise_evaluation_completed' && event.data.exerciseId === refs.exerciseId)).toHaveLength(1);
    expect(returns).toBe(retry ? 2 : 1);
    if (example.id.startsWith('sospesa')) {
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
}

const observation = 'Equal means imply equal variance';
const claim = 'Stessa media, stessa dispersione';
const units = 'L’unità è il minuto';
const response = `${claim}. ${units}.`;
const challenge = 'La media da sola non fissa gli scarti dei singoli valori.';

for (const mode of ['after_success', 'repeated', 'different', 'other_step', 'withdrawn', 'ambiguous', 'inline', 'queued'] as const) {
  test(`D11: a change of chat preserves an exact observation, not an old judgement (${mode})`, async () => {
    test.setTimeout(120_000);
    await page.setViewportSize(mode === 'after_success' ? { width: 390, height: 844 } : { width: 1280, height: 900 });
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: `Media e dispersione ${mode}`, goal: { expectedKnowledge: 'Varianza', expectedCapabilities: 'Confrontare dati' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Confrontare dati' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    const first = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'stats', newChat: true });
    await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId: 't1', level: 2, at: new Date('2026-01-02T03:00:00.000Z') });
    const criterion = mode === 'ambiguous' ? 'Calcola la radice della varianza'
      : mode === 'inline' ? 'Distingue `AVG` da `STDDEV`' : item.evaluation.criteria[0]!.text;
    function draft(subject: string) {
      let prompt = subject === 'autobus'
        ? 'Due gruppi di autobus partono da quartieri diversi e impiegano lo stesso tempo medio per raggiungere la stazione.'
        : `Due gruppi di ${subject} hanno lo stesso tempo medio.`;
      if (mode === 'inline' && subject === 'autobus') prompt = `Per gli ${subject} confronta \`SELECT 'A. B'\` e le misure.`;
      if (mode === 'ambiguous') prompt = `Per gli ${subject} la varianza è 64 min². Quanto vale la deviazione standard? Converti 480 secondi in minuti.`;
      return { ...item, itemId: `d11-${subject}`, prompt: mode === 'ambiguous' ? prompt
        : `${prompt} Hanno la stessa dispersione? In quale unità esprimi la deviazione standard se i tempi sono in minuti?`,
        referenceAnswer: mode === 'ambiguous' ? '√64 = 8 minuti. Anche 480 secondi sono 8 minuti.'
          : 'Non necessariamente. Gli scarti possono essere diversi. La deviazione standard si esprime in minuti.',
        evaluation: { criteria: [{ id: 'c1', text: criterion }, { id: 'c2', text: 'Indica l’unità di misura' }] } };
    }
    const example = { id: 'd11', answer: response, second: units, message: challenge, expected: null,
      misconceptions: [{ text: observation, criterionId: 'c1', quote: claim }] };
    if (mode === 'ambiguous') {
      example.answer = `7 minuti. ${units}.`;
      example.message = 'Controlla la radice.';
      example.misconceptions = [{ text: 'Square root of 64 is 7', criterionId: 'c1', quote: '7 minuti' }];
    }
    scenario = { ...example, item: draft('autobus') };
    hold = undefined;
    await client.startTutor(projectId, { commandId: newCommandId(), sessionId: first.refs.sessionId!, expectedActivationVersion: 1 });
    await tutorTurnDone(client, projectId);

    async function prepare() {
      const itemId = scenario.item!.itemId;
      await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 3 });
      await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.some((entry) => entry.status === 'admitted' && entry.itemId === itemId),
        { timeout: 30_000, message: itemId }).toBe(true);
    }
    async function previousAnswer() {
      await prepare();
      const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: scenario.answer } } });
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');
      await tutorTurnDone(client, projectId);
      const view = await client.getExercise(projectId, exerciseId);
      if (view.phase !== 'evaluated') throw new Error('Missing previous assessment');
      expect(view.evidence.outcome).toBe('partial');
      return { exerciseId, evidenceId: view.evidence.evidenceId };
    }
    const prior = await previousAnswer();
    expect(lastErrors).toEqual([{ kind: 'observed', targetId: 't1', evidenceId: prior.evidenceId, criterionId: 'c1', misconceptionIndex: 0 }]);
    let met: string | undefined;
    if (mode === 'after_success' || mode === 'withdrawn') {
      scenario = { id: 'd11', item: draft('treni'), first: known, answer: known, message: 'Hai distinto la media dalla dispersione. Controlla l’unità.', expected: null };
      met = (await previousAnswer()).evidenceId;
      expect(lastErrors).toEqual([]);
    }
    scenario = { ...example, item: draft('atleti') };
    if (mode === 'withdrawn' || mode === 'queued') scenario.message = 'Ti ricordi la tua risposta sugli autobus?';
    if (mode === 'ambiguous') {
      scenario.answer = `7 minuti. 480 secondi = 7 minuti. ${units}.`;
      scenario.check = { kind: 'execution', criterionId: 'c1', basis: '480 secondi', step: '7 minuti' };
      scenario.message = 'Controlla la conversione.';
    }
    if (mode === 'repeated' || mode === 'inline') {
      scenario.check = { kind: 'principle', criterionId: 'c1', basis: 'Stessa media', step: 'stessa dispersione' };
      if (mode === 'inline') scenario.misconceptions = [{ text: observation, criterionId: 'c1', quote: 'stessa dispersione' }];
    }
    if (mode === 'other_step') {
      scenario.answer = `${claim}. Gli scarti sono 1 e 2, la somma è 5. ${units}.`;
      scenario.check = { kind: 'execution', criterionId: 'c1', basis: 'Gli scarti sono 1 e 2', step: 'la somma è 5' };
      scenario.message = 'Controlla la somma degli scarti.';
    }
    if (mode === 'different') {
      scenario.answer = `La dispersione coincide col valore medio. ${units}.`;
      scenario.misconceptions = [{ criterionId: 'c1', text: 'Variance is the mean', quote: 'La dispersione coincide col valore medio' }];
    }
    const next = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'stats', newChat: true });
    expect(next.refs.sessionId).not.toBe(first.refs.sessionId);
    await prepare();
    await page.goto('/');
    await page.getByTestId(`home-project-${projectId}`).click();
    await expect(page.getByText('Partiamo dalla dispersione.')).toBeVisible();
    const invitation = page.getByRole('paragraph').filter({ hasText: 'Se vuoi,' });
    await expect(invitation).toHaveCount(0);
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    const panel = page.getByTestId('exercise-panel');
    await expect(panel.getByRole('heading', { name: scenario.item!.prompt })).toBeVisible();
    const input = panel.getByLabel('Risposta', { exact: true });
    await tabTo(page, input);
    await page.keyboard.insertText(scenario.answer);
    await page.keyboard.press('Control+Enter');
    await expect(panel.getByTestId('exercise-difficulty')).toBeFocused();
    await expect(invitation).toHaveCount(0);
    const difficulty = panel.getByRole('button', { name: 'Non so dirlo', exact: true });
    await tabTo(page, difficulty);
    hold = Promise.withResolvers<void>();
    returns = 0;
    rejectComment = mode === 'queued';
    try {
      await page.keyboard.press('Enter');
      await expect.poll(() => returns).toBe(1);
      if (mode === 'queued') {
        const session = { sessionId: next.refs.sessionId!, expectedActivationVersion: 2 };
        await client.sendTutorMessage(projectId, { ...session, commandId: newCommandId(), text: queuedQuestion });
        expect((await client.getProject(projectId)).conversation?.entries).toContainEqual(expect.objectContaining({ text: queuedQuestion, delivery: 'queued' }));
        hold.resolve();
        await expect.poll(async () => (await client.getProject(projectId)).conversation?.status).toBe('failed');
        hold = Promise.withResolvers<void>();
        await client.retryTutor(projectId, { ...session, commandId: newCommandId() });
        await expect.poll(() => returns).toBe(2);
        expect((await client.getProject(projectId)).conversation?.entries).toContainEqual(expect.objectContaining({ text: queuedQuestion, delivery: 'delivered' }));
      }
      const view = await client.getExercise(projectId, exerciseId);
      if (view.phase !== 'evaluated') throw new Error('No current assessment');
      const point = { targetId: 't1', evidenceId: view.evidence.evidenceId, criterionId: 'c1', misconceptionIndex: 0 };
      expect(lastErrors).toEqual([mode === 'different' ? { ...point, kind: 'observed' }
        : { ...point, previousEvidenceId: prior.evidenceId, ...(met ? { kind: 'after_success', metEvidenceId: met } : { kind: 'repeated' }) }]);
      if (mode === 'withdrawn' || mode === 'queued') await client.contestEvaluation(projectId, { commandId: newCommandId(), exerciseId: prior.exerciseId });
    } finally { hold.resolve(); hold = undefined; }
    const guidanceText = mode === 'repeated' || mode === 'inline' ? 'cerca un controesempio'
      : mode === 'other_step' || mode === 'ambiguous' ? 'rifai solo questa operazione' : 'completa solo il punto';
    const reference = mode === 'after_success' ? 'treni' : mode === 'repeated' || mode === 'inline' ? 'autobus' : null;
    await expect(invitation).toContainText(guidanceText);
    await reloadConversation(page);
    await expect(invitation).toHaveCount(1);
    await expect(invitation).toContainText(guidanceText);
    if (reference) {
      await expect(invitation).toContainText(reference);
      if (mode === 'inline') await expect(invitation.locator('code')).toHaveText(["SELECT 'A. B'", 'AVG', 'STDDEV']);
      else {
        await expect(invitation).toContainText(`Due gruppi di ${reference}`);
        await expect(invitation).toContainText(mode === 'after_success' ? 'tempo medio»' : '…»');
        await expect(invitation).toContainText(criterion);
      }
      await expect(invitation).toContainText(mode === 'after_success' ? 'ti era riuscito' : 'era da rivedere');
      await expect(invitation).not.toContainText(claim);
    } else await expect(invitation).not.toContainText(/autobus|treni/);
    if (mode === 'queued') {
      await expect(page.getByText(unitExplanation, { exact: true })).toHaveCount(1);
      await expect(page.getByText(queuedQuestion, { exact: true })).toHaveCount(1);
      await expect.poll(async () => (await client.getProject(projectId)).conversation?.status).toBe('idle');
    }
    if (mode === 'withdrawn' || mode === 'queued') {
      await expect(page.getByText('Ti ricordi la tua risposta sugli autobus?')).toHaveCount(0);
      await expect(page.getByText(/La cronologia è cambiata/)).toBeVisible();
    }
    await expect(panel.getByRole('heading', { name: 'In parte', exact: true })).toBeVisible();
    await expect(panel.getByTestId('exercise-criterion-c1')).toContainText('Da rivedere');
    await expect(page.getByText(observation, { exact: true })).toHaveCount(0);
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    expect(history.events.filter((event) => event.type === 'exercise_evaluation_completed' && event.data.exerciseId === exerciseId)).toHaveLength(1);
  });
}
