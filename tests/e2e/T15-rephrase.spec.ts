// T15: ↻ «Riformula» on the real messages of the conversation: keyboard, earlier messages, phone, artifact loading, exercises.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { Locator, Page, Route } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { openOnlyProject, reloadConversation } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

const performanceId = crypto.randomUUID();
const FIRST = 'Prima spiegazione.';
const SECOND = 'Seconda spiegazione.';
const SUMMARY = 'Il primario invia le scritture alla replica.';

interface Call { name: string; args: object; hold?: Promise<void> }
const explain = (message: string, artifacts?: object[]): Call => ({ name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message, ...(artifacts ? { artifacts } : {}) } } });

let provider: Server;
let client: MentatClient;
let projectId = '';
let sessionId = '';
let cookie = '';
const item = { itemId: 'browser-t15', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: 'Quale join conserva tutte le righe a sinistra?', options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 45, version: 1, status: 'draft' };
let generated = 0;
const tutorScript: Call[] = [];
let releaseArtifact: () => void = () => undefined;
let artifactGate: Promise<void> = Promise.resolve();

test.describe.configure({ mode: 'serial' });
test.beforeAll(async ({ baseURL }) => {
  provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const names = input.tools.map((tool) => tool.function.name);
      const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
      const userText = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
      let name = names[0]!;
      let output: unknown;
      let wait: Promise<void> = Promise.resolve();
      if (names.includes('submit_artifact')) {
        name = 'submit_artifact';
        output = { type: 'diagram', source: 'flowchart LR\n  primario[Primario] --> replica[Replica]', semanticSummary: SUMMARY };
        wait = artifactGate;
      } else if (names.includes('explain')) {
        const next = tutorScript.shift() ?? explain('Spiegazione di riserva.');
        name = next.name;
        output = next.args;
        if (next.hold) wait = next.hold;
      } else if (name === 'submit_summary') output = { summary: 'La conversazione ha spiegato la replica.', attachments: [] };
      else if (name === 'propose_roadmap') output = { version: '1', concepts: [
        { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
      ], targets: [
        { id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 },
      ], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] };
      else if (name === 'submit_exercise_draft') output = { item: { ...item, itemId: `t15-${++generated}` } };
      else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      else output = { decision: 'keep', rationale: 'Esercizio determinabile.', unresolvedSubstantialIssue: false, item: (JSON.parse(userText) as { draft: object }).draft };
      void wait.then(() => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(`data: ${JSON.stringify({ id: 't15', object: 'chat.completion.chunk', created: 1, model: 't15', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
        response.write('data: {"id":"t15","object":"chat.completion.chunk","created":1,"model":"t15","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
        response.end('data: [DONE]\n\n');
      });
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
  await client.bootstrap({ code: process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!, email: 't15-rephrase@example.test', password: 'a-t15-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: true, quality: false, content: false } });
  const credential = await client.saveInstanceCredential({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` });
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['tutor', 'tutor'], ['artifact_generator', 'artifact'], ['continuity_summary', 'summary']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  const created = await client.createProject({ commandId: newCommandId(), topic: 'SQL T15', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
  projectId = created.projectId;
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 30_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  sessionId = (await client.getProject(projectId)).focus.activeSessionId!;
});

test.afterAll(async () => {
  releaseArtifact();
  if (provider) { provider.closeAllConnections(); const closed = once(provider, 'close'); provider.close(); await closed; }
});

async function entries() { return (await client.getProject(projectId)).conversation?.entries ?? []; }

async function say(text: string, reply: Call) {
  tutorScript.push(reply);
  const before = (await entries()).length;
  const focus = (await client.getProject(projectId)).focus;
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: focus.activationVersion, text });
  await expect.poll(async () => (await entries()).length, { timeout: 30_000 }).toBe(before + 2);
}

async function openChat(page: Page, baseURL: string) {
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: baseURL }]);
  await openOnlyProject(page);
  await page.getByRole('button', { name: 'Apri conversazione' }).click();
  await expect(page.getByLabel('Messaggio al Tutor')).toBeVisible();
}

async function rephraseLatest(page: Page, label: string) {
  await page.getByRole('button', { name: 'Riformula', exact: true }).last().click();
  await page.getByRole('group', { name: 'Forma della riformulazione' }).getByRole('button', { name: label }).click();
}

/** The ↻ control is shown by the opacity of its holder (never display:none), so the keyboard can always reach it. */
const holder = (button: Locator) => button.locator('xpath=..');

test('the creation form offers no preference about how to be explained to', async ({ page, baseURL }) => {
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: baseURL! }]);
  await page.goto('/');
  const form = page.locator('form').filter({ has: page.locator('#project-topic') });
  // The questions open with the topic once the account has a project.
  await page.locator('#project-topic').click();
  await expect(form.locator('input, textarea, select')).toHaveCount(3);
  await expect(form.locator('input[type="radio"], input[type="checkbox"], select')).toHaveCount(0);
  // «Per esempio» in a hint shows what to write. It is no choice of the learner.
  await expect(form.getByText(/diagramm|con esempi|più esempi|breve|dettagliat|Riformula/i)).toHaveCount(0);
});

test('with the keyboard: the choice is a message at the end, the explanation links back and the original is unchanged', async ({ page, baseURL }) => {
  await say('Spiegami', explain(FIRST));
  await say('Continua', explain(SECOND));
  const before = await entries();
  await openChat(page, baseURL!);
  const buttons = page.getByRole('button', { name: 'Riformula', exact: true });
  await expect(buttons).toHaveCount(2);
  const earlier = buttons.first();
  const latest = buttons.last();
  // Always shown under the latest message; under the earlier ones only with the mouse or the focus.
  await expect(holder(latest)).toHaveCSS('opacity', '1');
  await page.mouse.move(0, 0);
  await expect(holder(earlier)).toHaveCSS('opacity', '0');
  await page.locator('.tutor-entry').filter({ hasText: FIRST }).hover();
  await expect(holder(earlier)).toHaveCSS('opacity', '1');
  await page.mouse.move(0, 0);
  await expect(holder(earlier)).toHaveCSS('opacity', '0');
  await earlier.focus();
  await expect(holder(earlier)).toHaveCSS('opacity', '1');
  await latest.focus();
  await expect(holder(earlier)).toHaveCSS('opacity', '0');

  await page.keyboard.press('Enter');
  await expect(latest).toHaveAttribute('aria-expanded', 'true');
  const choices = page.getByRole('group', { name: 'Forma della riformulazione' });
  for (const name of ['più breve', 'con un esempio', 'con un diagramma', 'più dettagliata', 'più semplice']) {
    await page.keyboard.press('Tab');
    await expect(choices.getByRole('button', { name, exact: true })).toBeFocused();
  }
  await page.keyboard.press('Escape');
  await expect(latest).toHaveAttribute('aria-expanded', 'false');
  await expect(choices).toHaveCount(0);
  // Escape closed the menu only: the study screen (a modal dialog) is still there and the focus is back on ↻.
  await expect(page.getByLabel('Messaggio al Tutor')).toBeVisible();
  await expect(latest).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(choices.getByRole('button', { name: 'più breve' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(choices.getByRole('button', { name: 'con un esempio' })).toBeFocused();
  tutorScript.push(explain('Esempio: due tabelle con una chiave comune.'));
  await page.keyboard.press('Enter');
  // The menu closes with the choice: the focus does not fall to the page, it stays on ↻ (the study screen is a modal dialog).
  await expect(latest).toBeFocused();

  // The server fact first: the choice, linked to the original, then the new explanation.
  const original = before.find((entry) => entry.text === SECOND)!;
  await expect.poll(async () => (await entries()).slice(-2), { timeout: 30_000 }).toMatchObject([
    { author: 'learner', text: '↻ con un esempio', choice: 'example', rephraseOf: original.entryId },
    { author: 'tutor', action: 'explain', text: 'Esempio: due tabelle con una chiave comune.', rephraseOf: original.entryId },
  ]);
  expect((await entries()).slice(0, before.length)).toEqual(before);
  // Then the page: the choice and the explanation are the last messages, «Riformulazione di: …» points back, the original stays.
  const shown = page.locator('.tutor-entry');
  await expect(shown.nth(-2)).toContainText('↻ con un esempio');
  await expect(shown.last()).toContainText('Riformulazione di: «Seconda spiegazione.»');
  await expect(shown.last()).toContainText('Esempio: due tabelle con una chiave comune.');
  await expect(page.getByText(SECOND, { exact: true })).toHaveCount(1);
  await expect(holder(buttons.last())).toHaveCSS('opacity', '1');
  // ↻ of the answered message kept the focus; once it moves away the earlier ↻ is hidden again.
  await page.getByLabel('Messaggio al Tutor').focus();
  await expect(holder(buttons.nth(-2))).toHaveCSS('opacity', '0');
});

test('on a phone the latest ↻ is in view and the earlier ones are reached by focus', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openChat(page, baseURL!);
  const buttons = page.getByRole('button', { name: 'Riformula', exact: true });
  const latest = buttons.last();
  await latest.scrollIntoViewIfNeeded();
  await expect(latest).toBeVisible();
  await expect(holder(latest)).toHaveCSS('opacity', '1');
  const box = (await latest.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect(box.y + box.height).toBeLessThanOrEqual(844);
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await buttons.first().focus();
  await expect(holder(buttons.first())).toHaveCSS('opacity', '1');
});

test('while an artifact is loading ↻ stays usable and the diagram arrives in its original message', async ({ page, baseURL }) => {
  const gate = Promise.withResolvers<void>();
  artifactGate = gate.promise;
  releaseArtifact = gate.resolve;
  await say('Mostrami il percorso', explain('Il percorso delle scritture.', [{ type: 'diagram', goal: 'Mostra il percorso delle scritture dal primario alla replica' }]));
  await openChat(page, baseURL!);
  await expect(page.getByText('Sto preparando il diagramma…', { exact: true })).toBeVisible();
  const original = (await entries()).at(-1)!;
  expect(original.artifacts?.[0]?.status).not.toBe('ready');
  tutorScript.push(explain('In breve: il primario scrive, la replica copia.'));
  await page.getByRole('button', { name: 'Riformula', exact: true }).last().click();
  await page.getByRole('group', { name: 'Forma della riformulazione' }).getByRole('button', { name: 'più breve' }).click();
  await expect.poll(async () => (await entries()).slice(-2), { timeout: 30_000 }).toMatchObject([
    { author: 'learner', choice: 'shorter', rephraseOf: original.entryId },
    { author: 'tutor', text: 'In breve: il primario scrive, la replica copia.', rephraseOf: original.entryId },
  ]);
  await expect(page.getByText('In breve: il primario scrive, la replica copia.')).toBeVisible();
  await expect(page.getByText('Sto preparando il diagramma…', { exact: true })).toBeVisible();
  releaseArtifact();
  await expect.poll(async () => (await entries()).find((entry) => entry.entryId === original.entryId)?.artifacts?.[0]?.status, { timeout: 30_000 }).toBe('ready');
  await expect(page.getByText('Sto preparando il diagramma…', { exact: true })).toHaveCount(0);
});

test('during an exercise ↻ is hidden and refused, and it comes back with the result', async ({ page, baseURL }) => {
  await openChat(page, baseURL!);
  const buttons = page.getByRole('button', { name: 'Riformula', exact: true });
  await expect(buttons.first()).toBeAttached();
  const composer = page.getByLabel('Messaggio al Tutor');
  const back = page.getByRole('button', { name: 'Torna al messaggio' });
  tutorScript.push(explain('La replica segue il primario.'));
  await buttons.last().click();
  await page.getByRole('group', { name: 'Forma della riformulazione' }).getByRole('button', { name: 'più breve' }).click();
  await expect(back).toBeVisible();
  await composer.fill('/shorter');
  await expect(page.getByTestId('tutor-command')).toBeVisible();
  await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
  await expect.poll(async () => ((await client.getProject(projectId)).exercisePreparations ?? []).map((preparation) => preparation.status), { timeout: 30_000 }).toContain('admitted');
  await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' });
  const panel = page.getByTestId('exercise-panel');
  await expect(panel).toBeVisible();
  await expect(back).toHaveCount(0);
  await reloadConversation(page);
  await expect(panel).toBeVisible();
  await expect(back).toHaveCount(0);
  await expect(buttons).toHaveCount(0);
  await expect(composer).toHaveCount(0);
  await expect(page.getByTestId('tutor-command')).toHaveCount(0);
  const before = await entries();
  const focus = (await client.getProject(projectId)).focus;
  await expect(client.rephraseTutorEntry(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: focus.activationVersion, entryId: before.findLast((entry) => entry.author === 'tutor')!.entryId, choice: 'shorter' })).rejects.toMatchObject({ status: 409 });
  expect(await entries()).toEqual(before);
  await panel.getByLabel('LEFT JOIN', { exact: true }).check();
  await panel.getByTestId('exercise-submit').click();
  await panel.getByTestId('exercise-difficulty-easy').click();
  await expect.poll(async () => ((await client.getProject(projectId)).exercises ?? []).filter((exercise) => exercise.phase === 'evaluated').length, { timeout: 30_000 }).toBe(1);
  await expect(buttons.first()).toBeAttached();
  await expect(composer).toHaveValue('/shorter');
  await composer.press('Escape');
  await expect(back).toBeVisible();
});

test('two overlapping choices keep a command each: the retry of the one whose answer was lost repeats its own commandId', async ({ page, baseURL }) => {
  await openChat(page, baseURL!);
  const all = await entries();
  const tutorEntries = all.filter((entry) => entry.author === 'tutor');
  const first = tutorEntries.at(-2)!;
  const second = tutorEntries.at(-1)!;
  // ↻ of a message, found by its text: the latest message changes while the choices are answered. A rephrasing quotes the start of its original, so the first match is the original itself.
  const controlOf = (entry: { text: string }) => page.locator('.tutor-entry').filter({ hasText: entry.text }).first().getByRole('button', { name: 'Riformula', exact: true });
  const sent: { commandId: string; entryId: string; choice: string; route: Route }[] = [];
  await page.route('**/commands/rephrase_tutor_entry', (route) => {
    const body = JSON.parse(route.request().postData()!) as { commandId: string; entryId: string; choice: string };
    sent.push({ ...body, route });
  });
  const choose = async (entry: { text: string }, label: string) => {
    await controlOf(entry).click();
    await page.getByRole('group', { name: 'Forma della riformulazione' }).getByRole('button', { name: label }).click();
  };
  tutorScript.push(explain('Prima riformulata.'), explain('Seconda riformulata.'));
  // A (on the earlier message) and B (on the latest) are both in flight when the first answer arrives.
  await choose(first, 'più breve');
  await choose(second, 'con un esempio');
  await expect.poll(() => sent.length, { timeout: 30_000 }).toBe(2);
  const a = sent.find((request) => request.entryId === first.entryId)!;
  const b = sent.find((request) => request.entryId === second.entryId)!;
  expect(a.commandId).not.toBe(b.commandId);
  await a.route.continue();
  await expect.poll(async () => (await entries()).filter((entry) => entry.choice === 'shorter' && entry.rephraseOf === first.entryId).length, { timeout: 30_000 }).toBe(1);
  // B reaches the server but its answer is lost on the way back.
  await b.route.fetch();
  await b.route.abort('failed');
  const failure = page.getByTestId('tutor-command-failed');
  await expect(failure).toContainText('Conferma non ricevuta');
  const choicesOfB = async () => (await entries()).filter((entry) => entry.choice === 'example' && entry.rephraseOf === second.entryId);
  await expect.poll(async () => (await choicesOfB()).length, { timeout: 30_000 }).toBe(1);
  // The retry of the same choice repeats the command: the server answers with the stored receipt and records nothing more.
  await page.unroute('**/commands/rephrase_tutor_entry');
  await reloadConversation(page);
  await expect(failure).toContainText('con un esempio');
  expect(sent).toHaveLength(2);
  const retried = page.waitForRequest((request) => request.url().includes('/commands/rephrase_tutor_entry'));
  await choose(second, 'con un esempio');
  expect((JSON.parse((await retried).postData()!) as { commandId: string }).commandId).toBe(b.commandId);
  await expect(failure).toHaveCount(0);
  await expect.poll(async () => (await entries()).filter((entry) => entry.author === 'tutor').length, { timeout: 30_000 }).toBeGreaterThanOrEqual(tutorEntries.length + 2);
  expect(await choicesOfB()).toHaveLength(1);
});

test('retrying the first of two pending choices keeps that choice in view until its receipt arrives', async ({ page, baseURL }) => {
  await openChat(page, baseURL!);
  const routeUrl = '**/commands/rephrase_tutor_entry';
  const failure = page.getByTestId('tutor-command-failed');
  await page.route(routeUrl, (route) => route.abort('failed'), { times: 2 });
  for (const label of ['più breve', 'con un esempio']) {
    const lost = page.waitForEvent('requestfailed', (request) => request.url().endsWith('/commands/rephrase_tutor_entry'));
    await rephraseLatest(page, label);
    await lost;
  }
  await reloadConversation(page);
  await expect(failure).toContainText('più breve');
  const release = Promise.withResolvers<void>();
  await page.route(routeUrl, async (route) => { await release.promise; await route.continue(); }, { times: 1 });
  try {
    tutorScript.push(explain('La replica segue il registro.'));
    await failure.getByRole('button', { name: /Riprova/ }).click();
    await expect(failure).toContainText('Attendo la conferma');
    await expect(failure).toContainText('più breve');
    await expect(failure.getByRole('button', { name: /Annulla/ })).toBeDisabled();
  } finally { release.resolve(); }
  await expect(failure).toContainText('con un esempio');
  await failure.getByRole('button', { name: /Annulla/ }).click();
  await expect(page.getByText('La replica segue il registro.', { exact: true })).toBeVisible();
  await reloadConversation(page);
  await expect(failure).toHaveCount(0);
});

test('stopping a queued clarification cannot attach the preceding answer on the same original', async ({ page, baseURL }) => {
  await openChat(page, baseURL!);
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  tutorScript.push({ ...explain('Primo chiarimento completo.'), hold: first.promise }, { ...explain('Secondo chiarimento fermato.'), hold: second.promise });
  try {
    await rephraseLatest(page, 'più breve');
    await expect.poll(() => tutorScript.length).toBe(1);
    await rephraseLatest(page, 'con un esempio');
    const queued = page.getByText('in coda', { exact: true });
    await expect(queued).toBeVisible();
    first.resolve();
    await expect.poll(() => tutorScript.length).toBe(0);
    await expect(queued).toHaveCount(0);
    await expect(page.locator('.tutor-entry[data-author="tutor"]').getByText('Primo chiarimento completo.', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Ferma', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Ferma', exact: true })).toHaveCount(0);
    second.resolve();
    await reloadConversation(page);
    await expect(page.getByText('Primo chiarimento completo.', { exact: true })).toBeVisible();
    await expect(page.getByTestId('tutor-return')).toHaveCount(0);
    const log = await entries();
    const choices = log.filter((entry) => entry.choice).slice(-2);
    expect(choices[1]?.rephraseOf).toBe(choices[0]?.rephraseOf);
    expect(log.find((entry) => entry.text === 'Primo chiarimento completo.')?.rephraseRequestSeq).toBe(choices[0]!.seq);
    expect(log.some((entry) => entry.text === 'Secondo chiarimento fermato.')).toBe(false);
  } finally {
    first.resolve();
    second.resolve();
  }
});

test('T06: after reload the variant can reach an older original, not another message with the same prefix', async ({ page, baseURL }) => {
  const prefix = 'La tabella dei clienti compare per prima. Per capire chi appare nel risultato devi guardare la join: ';
  const source = `${prefix}LEFT JOIN mantiene i clienti senza ordini.`;
  await say('Primo caso', explain(source));
  const original = (await entries()).at(-1)!;
  const focus = (await client.getProject(projectId)).focus;
  for (let i = 0; i < 25; i++) {
    const text = `${prefix}INNER JOIN lascia solo le corrispondenze. Caso ${i}.`;
    tutorScript.push(explain(text));
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: focus.activationVersion, text: `Caso ${i}` });
    await expect.poll(async () => (await entries()).at(-1)?.text).toBe(text);
  }
  await openChat(page, baseURL!);
  const chat = page.getByRole('region', { name: 'Conversazione di studio' });
  await chat.getByRole('button', { name: 'Mostra messaggi precedenti' }).click();
  const from = chat.locator('.tutor-entry').filter({ hasText: source });
  await from.getByRole('button', { name: 'Riformula', exact: true }).click();
  tutorScript.push(explain('Rimangono i clienti senza ordini.'));
  await chat.getByRole('button', { name: 'più breve', exact: true }).click();
  await expect.poll(async () => (await entries()).at(-1)).toMatchObject({ author: 'tutor', rephraseOf: original.entryId });
  await expect(chat.getByText('Rimangono i clienti senza ordini.', { exact: true })).toBeVisible();
  await reloadConversation(page);
  await expect(from).toHaveCount(0);
  const draft = chat.getByLabel('Messaggio al Tutor');
  await draft.fill('Controllo il tipo di join.');
  const back = chat.locator('.tutor-entry').last().getByRole('button', { name: 'Vai all’originale' });
  await expect(back).toBeVisible();
  await back.press('Enter');
  await expect(from).toBeFocused();
  await expect(from).toBeInViewport();
  await expect(draft).toHaveValue('Controllo il tipo di join.');
  expect((await entries()).at(-1)?.text).toBe('Rimangono i clienti senza ordini.');
});
