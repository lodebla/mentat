import { createServer } from 'node:http';
import { once } from 'node:events';
import type { Locator } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { openOnlyProject } from '../../packages/testing/src/browser';

// V10: at the first study session the «se… allora» box asks once when the learner will review, and the Tutor's first turn waits for the
// choice. An example fills the field without saving it; «Salva» keeps the plan and lets the Tutor start; «Oggi» shows it in one line
// with «Modifica». Keyboard only for the learner's choices; server state first, then the page. The «Non ora» branch, its persistence and
// a box left unanswered are covered through the public API (tests/V10-acceptance.test.ts, tests/V10-return-plan.test.ts). This spec
// is the one the e2e runner leaves without a prepared «Non ora» (packages/testing/src/run-playwright.ts).
let performanceId = '';
const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const isTutor = body.includes('"name":"ask"');
    const name = isTutor ? 'ask' : 'propose_roadmap';
    const args = isTutor
      ? { conceptId: 'a', intent: 'Ragionare', presentation: { message: 'Che cosa proveresti per primo?' }, response: { kind: 'choice', options: ['Prima opzione', 'Seconda opzione'] } }
      : { version: '1', concepts: [{ id: 'a', title: 'Alfa', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [1, 2, 3].map((n) => ({ id: `a${n}`, conceptId: 'a', revision: '1', statement: `Alfa ${n}`, requiredLevel: 2 })), performances: [{ id: performanceId, description: 'Risultato', conceptIds: ['a'] }] };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"browser-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":40,"completion_tokens":9,"total_tokens":49}}\n\n');
    response.end('data: [DONE]\n\n');
  });
});
test.beforeAll(async () => {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
});
test.afterAll(async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  provider.close(() => resolve());
  await promise;
});

type View = { prompt: boolean; decision: string | null; returnPlan: { text: string } | null };

// PUSHWARN: the sentence is sent in the reminders, so wherever it is written the field says so, under it and in its description.
const REMINDER_NOTICE = 'Questa frase comparirà nei promemoria, anche a schermo bloccato.';
async function expectReminderNotice(field: Locator) {
  await expect(field.locator('xpath=..').getByText(REMINDER_NOTICE, { exact: true })).toBeVisible();
  await expect(field).toHaveAccessibleDescription(new RegExp(REMINDER_NOTICE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
}

test('the «se… allora» box: an example fills the field, «Salva» keeps the plan, «Oggi» shows it with «Modifica»', async ({ page }) => {
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Provider unavailable');
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
  await page.getByLabel('Email').fill('v10-browser@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-v10-browser-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
  const statuses = await page.evaluate(async (endpoint) => {
    const credential = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
    const { credentialId } = await credential.json() as { credentialId: string };
    const statuses = [];
    for (const role of ['roadmap_generator', 'tutor']) {
      const result = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} }) });
      statuses.push(result.status);
    }
    for (const disclosure of await (await fetch('/api/account/provider-disclosures')).json() as { role: string; disclosureId: string }[]) {
      statuses.push((await fetch('/api/account/provider-disclosures', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: disclosure.role, disclosureId: disclosure.disclosureId }) })).status);
    }
    return statuses;
  }, `http://127.0.0.1:${address.port}/v1`);
  expect(statuses.slice(0, 2)).toEqual([201, 201]);
  expect(statuses.slice(2).every((status) => status === 200)).toBe(true);
  const view = async () => page.evaluate(async () => (await fetch('/api/account/return-plan')).json() as Promise<View>);

  await page.getByLabel('Argomento').fill('Piano');
  await page.getByLabel('Cosa ti aspetti di sapere?').fill('Conoscere');
  await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Applicare');
  await page.getByTestId('create-project').click();
  const editor = page.getByRole('region', { name: 'Competenze per Piano' });
  await editor.getByRole('button', { name: 'Aggiungi competenza', exact: true }).click();
  const performance = editor.getByLabel('Competenza 1');
  performanceId = (await performance.getAttribute('data-testid'))!.replace('performance-statement-', '');
  await performance.fill('Risultato');
  await editor.getByRole('button', { name: 'Conferma competenze' }).click();
  const review = page.getByRole('region', { name: 'Roadmap per Piano' });
  await review.getByRole('button', { name: 'Crea la roadmap' }).click();
  await expect(review.getByRole('strong').filter({ hasText: 'Alfa' })).toBeVisible();
  await review.getByRole('button', { name: 'Approva roadmap' }).click();
  await expect(review.getByText('Roadmap approvata', { exact: false })).toBeVisible();
  // The approval alone does not ask.
  expect(await view()).toEqual({ prompt: false, decision: null, returnPlan: null });
  await expect(page.getByTestId('return-plan-prompt')).toHaveCount(0);

  // «Studia questo nodo»: the first study session asks, at the top of the session, and records that it asked.
  const tutorStarts: string[] = [];
  page.on('request', (request) => { if (request.url().endsWith('/commands/start_tutor')) tutorStarts.push(request.url()); });
  await page.getByRole('button', { name: 'Alfa: disponibile' }).click();
  const dialog = page.getByRole('dialog', { name: 'Vista della roadmap' });
  await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
  const conversation = page.getByRole('region', { name: 'Conversazione di studio' });
  const box = dialog.getByTestId('return-plan-prompt');
  await expect(box.getByRole('heading', { name: 'Il tuo piano per il ripasso' })).toBeVisible();
  await expect(box).toContainText('Fra qualche giorno ti proporrò dei ripassi brevi su quello che impari. Quando li farai?');
  const field = box.getByLabel('Quando ___, faccio il ripasso');
  await expectReminderNotice(field);
  await expect(field).toHaveValue('');
  // «Ricordamelo alle» is off by default; with no email or push service on this instance it cannot be turned on.
  const remind = box.getByRole('checkbox', { name: 'Ricordamelo alle' });
  await expect(remind).not.toBeChecked();
  await expect(remind).toBeDisabled();
  await expect(box.getByLabel('Ora del promemoria')).toBeDisabled();
  await expect(box).toContainText('Il promemoria non è disponibile');
  await expect(box.getByRole('button', { name: 'Salva', exact: true })).toBeVisible();
  await expect(box.getByRole('button', { name: 'Non ora', exact: true })).toBeVisible();
  // Shown once: the server no longer asks anywhere else, and the Tutor has not started while the box waits for a choice.
  await expect.poll(view).toEqual({ prompt: false, decision: null, returnPlan: null });
  await expect(conversation).toBeVisible();
  await expect(conversation.getByText('Che cosa proveresti per primo?')).toHaveCount(0);
  expect(tutorStarts).toEqual([]);

  // An example, chosen with the keyboard, fills the field and moves the focus there; nothing is saved.
  const example = box.getByRole('button', { name: 'Usa l’esempio «apro il computer al mattino»' });
  await expect(box.getByRole('button', { name: 'Usa l’esempio «finisco di cenare»' })).toBeVisible();
  await example.focus();
  await page.keyboard.press('Enter');
  await expect(field).toHaveValue('apro il computer al mattino');
  await expect(field).toBeFocused();
  await expect(box.getByTestId('return-plan-status')).toContainText('Esempio inserito nel campo');
  expect(await view()).toEqual({ prompt: false, decision: null, returnPlan: null });
  expect(tutorStarts).toEqual([]);
  await expect(conversation.getByText('Che cosa proveresti per primo?')).toHaveCount(0);

  // Enter in the field is «Salva»: the plan is confirmed on the server, then in words.
  await page.keyboard.press('Enter');
  await expect.poll(view).toMatchObject({ prompt: false, decision: 'saved', returnPlan: { text: 'apro il computer al mattino' } });
  await expect(box.getByTestId('return-plan-status')).toHaveText('Piano salvato: «Quando apro il computer al mattino, faccio il ripasso». Puoi cambiarlo da «Oggi» o da Account.');
  await expect(box.getByRole('button', { name: 'Salva', exact: true })).toHaveCount(0);
  // The choice made, the Tutor's first turn starts, once.
  await expect(conversation.getByText('Che cosa proveresti per primo?')).toBeVisible();
  expect(tutorStarts).toHaveLength(1);

  // «Oggi» shows the plan in one line with «Modifica»; the change is read back from the profile.
  await page.goto('/');
  const today = page.getByRole('region', { name: 'Oggi', exact: true });
  await expect(today.getByTestId('today-return-plan')).toHaveText('Il tuo piano: «Quando apro il computer al mattino, faccio il ripasso». Modifica');
  await today.getByRole('button', { name: 'Modifica il piano per il ripasso' }).press('Enter');
  const edit = today.getByLabel('Quando ___, faccio il ripasso');
  await expectReminderNotice(edit);
  await expect(edit).toBeFocused();
  await expect(edit).toHaveValue('apro il computer al mattino');
  expect.soft(await edit.evaluate((input) => input.scrollWidth - input.clientWidth)).toBeLessThanOrEqual(1);
  await edit.fill('finisco di cenare');
  await edit.press('Enter');
  await expect.poll(view).toMatchObject({ prompt: false, decision: 'saved', returnPlan: { text: 'finisco di cenare' } });
  await expect(today.getByTestId('today-status')).toHaveText('Piano aggiornato: «Quando finisco di cenare, faccio il ripasso».');
  await expect(today.getByTestId('today-return-plan')).toHaveText('Il tuo piano: «Quando finisco di cenare, faccio il ripasso». Modifica');
  await expect(today.getByRole('button', { name: 'Modifica il piano per il ripasso' })).toBeFocused();

  // The question does not come back when the session is reopened; the settings show the same plan.
  await openOnlyProject(page);
  await page.getByRole('button', { name: 'Apri conversazione' }).click();
  await expect(page.getByRole('region', { name: 'Conversazione di studio' })).toBeVisible();
  await expect(page.getByTestId('return-plan-prompt')).toHaveCount(0);
  await page.goto('/account');
  await page.getByRole('tab', { name: 'Promemoria e piano' }).click();
  const settings = page.getByRole('region', { name: 'Piano per il ripasso' });
  await expect(settings).toContainText('Il tuo piano: «Quando finisco di cenare, faccio il ripasso».');
  await expectReminderNotice(settings.getByLabel('Quando ___, faccio il ripasso'));
});
